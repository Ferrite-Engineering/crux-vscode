/**
 * Choosing the top module.
 *
 * Yosys's `hierarchy -auto-top` takes the root with the deepest hierarchy and
 * logs every root it considered:
 *
 * ```
 * root of   0 design levels: lonely
 * root of   1 design levels: beta
 * root of   1 design levels: alpha
 * Automatically selected beta as design top module.
 * ```
 *
 * When two or more roots tie for the greatest depth, its choice between them
 * is arbitrary, and a schematic of the wrong one would look like an answer.
 * That case asks the user ([decideTop]). A root deeper than every other is the
 * conventional top (a testbench over a design, a design over its unused
 * helpers) and is taken without asking.
 */

/** One root `hierarchy -auto-top` considered. */
export interface HierarchyRoot {
  readonly module: string;
  readonly levels: number;
}

/** What to do about the top after an auto-top run. */
export type TopDecision =
  | { readonly kind: 'auto'; readonly top: string | undefined }
  | { readonly kind: 'ambiguous'; readonly candidates: readonly string[] };

const ROOT_LINE = /^root of\s+(\d+) design levels?:\s+(\S+)/gm;

/** The roots logged by `hierarchy -auto-top` in [log] (a Yosys log file's text). */
export function parseHierarchyRoots(log: string): HierarchyRoot[] {
  const roots: HierarchyRoot[] = [];
  for (const match of log.matchAll(ROOT_LINE)) {
    const module = (match[2] ?? '').replace(/^\\/, '');
    if (module.length > 0) roots.push({ module, levels: Number(match[1]) });
  }
  return roots;
}

/**
 * Decide from [roots]: the deepest root, or every root tied for the greatest
 * depth when there are several (sorted, for a stable pick list). No roots
 * means Yosys's own pick stands (`top` undefined).
 */
export function decideTop(roots: readonly HierarchyRoot[]): TopDecision {
  if (roots.length === 0) return { kind: 'auto', top: undefined };
  const deepest = Math.max(...roots.map((root) => root.levels));
  const tied = [...new Set(roots.filter((root) => root.levels === deepest).map((root) => root.module))].sort();
  if (tied.length > 1) return { kind: 'ambiguous', candidates: tied };
  return { kind: 'auto', top: tied[0] };
}

/** The decider [decideTop] is, replaceable for the mutation proof only. */
export type TopDecider = (roots: readonly HierarchyRoot[]) => TopDecision;

/**
 * The entities a VHDL file declares, in order: what GHDL's `-e` can name.
 * Comments are removed first, so a commented-out entity is not offered.
 */
export function vhdlEntities(text: string): string[] {
  const code = text.replace(/--.*$/gm, '');
  const names: string[] = [];
  for (const match of code.matchAll(/^\s*entity\s+([A-Za-z][A-Za-z0-9_]*)\s+is\b/gim)) {
    const name = match[1];
    if (name !== undefined) names.push(name);
  }
  return names;
}

/** GHDL's message when `-e` names no unit and more than one root entity exists. */
export function ghdlFoundNoTop(stderr: string): boolean {
  return /no top unit found/.test(stderr);
}
