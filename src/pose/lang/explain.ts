// How a pose is built: each line of its recipe with the arguments filled in,
// the body regions each line sets, and which recipes use which. Used by the
// pose builder (src/ui/poseGallery.ts). See docs/pose-system.md.

import { DslError } from '../../dsl/tokens.ts';
import type { PoseArg, PoseDef, PoseExpr } from './ast.ts';
import { atomicRegion } from './channels.ts';
import { JOINT_ATOMS, OTHER_ATOMS, evaluatePose } from './evaluate.ts';
import type { PoseLibrary, PoseValue } from './evaluate.ts';

export interface RecipeLine {
  /** the line as written in the recipe */
  source: PoseExpr;
  /** the line with this call's parameter values filled in */
  expr: PoseExpr;
  override: boolean;
  /** name of the slot the line inserts (`$arms`), if it is a slot line */
  slot: string | null;
  /** channels and `goal.<effector>` keys the line sets */
  keys: string[];
  error: string | null;
}

export interface Recipe {
  def: PoseDef;
  /** parameter values for this call, defaults filled in */
  bound: Map<string, PoseExpr>;
  lines: RecipeLine[];
}

/** Atoms take sides, hand shapes, body parts and regions, never poses. */
export function isAtomName(name: string): boolean {
  return JOINT_ATOMS[name] !== undefined || OTHER_ATOMS[name] !== undefined;
}

function foldBin(op: '+' | '-' | '*' | '/', a: number, b: number): number | null {
  switch (op) {
    case '+':
      return a + b;
    case '-':
      return a - b;
    case '*':
      return a * b;
    case '/':
      return b === 0 ? null : a / b;
  }
}

/** Replace `$name` by its bound expression, folding arithmetic on plain numbers. */
export function substitute(e: PoseExpr, bound: ReadonlyMap<string, PoseExpr>): PoseExpr {
  switch (e.k) {
    case 'num':
    case 'word':
      return e;
    case 'param':
      return bound.get(e.name) ?? e;
    case 'neg': {
      const a = substitute(e.a, bound);
      return a.k === 'num' ? { k: 'num', v: -a.v } : { k: 'neg', a };
    }
    case 'bin': {
      const a = substitute(e.a, bound);
      const b = substitute(e.b, bound);
      if (a.k === 'num' && b.k === 'num') {
        const v = foldBin(e.op, a.v, b.v);
        if (v !== null) {
          return { k: 'num', v };
        }
      }
      return { k: 'bin', op: e.op, a, b };
    }
    case 'call':
      return { k: 'call', name: e.name, args: e.args.map((x) => ({ name: x.name, value: substitute(x.value, bound) })) };
  }
}

/**
 * Parameter values of a call: the given arguments (positional in order, then
 * named), else the defaults with earlier parameters filled in. A parameter
 * without a default and without an argument (a part's `side`) is shown with
 * `both`, or its own name.
 */
export function bindArgs(def: PoseDef, args: PoseArg[]): Map<string, PoseExpr> {
  const given = new Map<string, PoseExpr>();
  let pos = 0;
  for (const a of args) {
    if (a.name === null) {
      const p = def.params[pos];
      pos++;
      if (p !== undefined) {
        given.set(p.name, a.value);
      }
    } else {
      given.set(a.name, a.value);
    }
  }
  const bound = new Map<string, PoseExpr>();
  for (const p of def.params) {
    const arg = given.get(p.name);
    if (arg !== undefined) {
      bound.set(p.name, arg);
    } else if (p.def !== null) {
      bound.set(p.name, substitute(p.def, bound));
    } else {
      bound.set(p.name, { k: 'word', w: p.name === 'side' ? 'both' : p.name });
    }
  }
  return bound;
}

/** Channels and `goal.<effector>` keys of an evaluated pose. */
export function valueKeys(v: PoseValue): string[] {
  return [...v.ch.keys(), ...[...v.goals.keys()].map((e) => `goal.${e}`)];
}

/** Each line of a recipe for one call, with the regions it sets. */
export function explainPose(lib: PoseLibrary, name: string, args: PoseArg[]): Recipe {
  const def = lib.get(name);
  if (def === undefined) {
    throw new DslError(`unknown pose "${name}"`);
  }
  const bound = bindArgs(def, args);
  const src: { source: PoseExpr; override: boolean }[] = def.body !== null
    ? def.body.map((l) => ({ source: l.expr, override: l.override }))
    : def.expr !== null ? [{ source: def.expr, override: false }] : [];
  const lines = src.map((l): RecipeLine => {
    const expr = substitute(l.source, bound);
    let keys: string[] = [];
    let error: string | null = null;
    try {
      keys = valueKeys(evaluatePose(lib, expr));
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    return { source: l.source, expr, override: l.override, slot: l.source.k === 'param' ? l.source.name : null, keys, error };
  });
  return { def, bound, lines };
}

/** Names of the library poses an expression uses (not atoms, functions or words such as sides). */
export function posesInExpr(lib: PoseLibrary, e: PoseExpr, out: Set<string> = new Set()): Set<string> {
  switch (e.k) {
    case 'word': {
      const r = lib.resolve(e.w);
      if (r !== undefined) {
        out.add(r);
      }
      break;
    }
    case 'call': {
      if (isAtomName(e.name)) {
        break;
      }
      const r = lib.resolve(e.name);
      if (r !== undefined) {
        out.add(r);
      }
      e.args.forEach((a, i) => {
        // the second argument of only() is a region
        if (!(e.name === 'only' && i === 1)) {
          posesInExpr(lib, a.value, out);
        }
      });
      break;
    }
    case 'bin':
      posesInExpr(lib, e.a, out);
      posesInExpr(lib, e.b, out);
      break;
    case 'neg':
      posesInExpr(lib, e.a, out);
      break;
    case 'num':
    case 'param':
      break;
  }
  return out;
}

/** Library poses a recipe uses in its lines and parameter defaults. */
export function referencedPoses(lib: PoseLibrary, def: PoseDef): string[] {
  const out = new Set<string>();
  for (const p of def.params) {
    if (p.def !== null) {
      posesInExpr(lib, p.def, out);
    }
  }
  for (const l of def.body ?? []) {
    posesInExpr(lib, l.expr, out);
  }
  if (def.expr !== null) {
    posesInExpr(lib, def.expr, out);
  }
  out.delete(def.name);
  return [...out];
}

/** Recipes that use a pose. */
export function usedBy(lib: PoseLibrary, name: string): string[] {
  return lib.all().filter((d) => d.name !== name && referencedPoses(lib, d).includes(name)).map((d) => d.name);
}

const SUMMARY_GROUPS: [string, string[]][] = [
  ['arms', ['l_arm', 'r_arm', 'l_hand', 'r_hand']],
  ['left arm', ['l_arm', 'l_hand']],
  ['right arm', ['r_arm', 'r_hand']],
  ['hands', ['l_hand', 'r_hand']],
  ['legs', ['l_leg', 'r_leg']],
  ['feet', ['l_foot', 'r_foot']],
  ['left arm', ['l_arm']],
  ['right arm', ['r_arm']],
  ['left hand', ['l_hand']],
  ['right hand', ['r_hand']],
  ['left leg', ['l_leg']],
  ['right leg', ['r_leg']],
  ['left foot', ['l_foot']],
  ['right foot', ['r_foot']],
  ['pelvis', ['pelvis']],
  ['torso', ['torso']],
  ['head', ['head']],
  ['supports', ['body']],
];

const ALL_ATOMIC = 12;

/** Short names for the parts of the body a set of channel keys covers: `arms`, `left leg`, ... */
export function regionSummary(keys: string[]): string[] {
  const left = new Set(keys.map((k) => atomicRegion(k) as string));
  if (left.size >= ALL_ATOMIC) {
    return ['whole body'];
  }
  const out: string[] = [];
  for (const [label, atoms] of SUMMARY_GROUPS) {
    if (atoms.every((a) => left.has(a))) {
      out.push(label);
      for (const a of atoms) {
        left.delete(a);
      }
    }
  }
  return out;
}
