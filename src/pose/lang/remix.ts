// A remix of a pose, as edited in the pose builder: a base pose with some of
// its arguments given, optionally mirrored, with body regions replaced by
// other poses, and optionally blended toward another pose. It is written as a
// single pose expression,
//
//   blend(layer(mirror(base(args)), only(pose, region), ...), other, t)
//
// where every part but the base is optional, so a remix can be a figure's
// pose or a quick key without defining anything. See docs/pose-system.md.

import type { PoseArg, PoseExpr } from './ast.ts';
import type { PoseLibrary } from './evaluate.ts';

export interface RegionSwap {
  region: string;
  pose: PoseExpr;
}

export interface Remix {
  /** canonical name of the base pose */
  base: string;
  /** arguments given to the base pose, by parameter name */
  args: Map<string, PoseExpr>;
  mirror: boolean;
  layers: RegionSwap[];
  blend: { pose: PoseExpr; t: number } | null;
}

export function emptyRemix(base: string): Remix {
  return { base, args: new Map(), mirror: false, layers: [], blend: null };
}

export function cloneRemix(r: Remix): Remix {
  return { base: r.base, args: new Map(r.args), mirror: r.mirror, layers: r.layers.map((l) => ({ ...l })), blend: r.blend === null ? null : { ...r.blend } };
}

function positional(name: string, args: PoseExpr[]): PoseExpr {
  return { k: 'call', name, args: args.map((value) => ({ name: null, value })) };
}

/** The base pose call alone, arguments in parameter order. */
export function remixBaseExpr(lib: PoseLibrary, r: Remix): PoseExpr {
  if (r.args.size === 0) {
    return { k: 'word', w: r.base };
  }
  const order = lib.get(r.base)?.params.map((p) => p.name) ?? [];
  const names = [...order.filter((n) => r.args.has(n)), ...[...r.args.keys()].filter((n) => !order.includes(n))];
  const args: PoseArg[] = [];
  for (const name of names) {
    const value = r.args.get(name);
    if (value !== undefined) {
      args.push({ name, value });
    }
  }
  return { k: 'call', name: r.base, args };
}

/** The remix as one pose expression. */
export function remixExpr(lib: PoseLibrary, r: Remix): PoseExpr {
  let e = remixBaseExpr(lib, r);
  if (r.mirror) {
    e = positional('mirror', [e]);
  }
  if (r.layers.length > 0) {
    e = positional('layer', [e, ...r.layers.map((l) => positional('only', [l.pose, { k: 'word', w: l.region }]))]);
  }
  if (r.blend !== null) {
    e = positional('blend', [e, r.blend.pose, { k: 'num', v: r.blend.t }]);
  }
  return e;
}

function allPositional(args: PoseArg[]): boolean {
  return args.every((a) => a.name === null);
}

/**
 * Read an expression back as a remix, if it has the shape remixExpr writes.
 * Returns null for other expressions, such as a mix or a bare atom.
 */
export function decomposeRemix(lib: PoseLibrary, e: PoseExpr): Remix | null {
  let cur = e;
  let blend: Remix['blend'] = null;
  if (cur.k === 'call' && cur.name === 'blend' && cur.args.length === 3 && allPositional(cur.args)) {
    const [a, b, t] = cur.args;
    if (a !== undefined && b !== undefined && t !== undefined && t.value.k === 'num') {
      blend = { pose: b.value, t: t.value.v };
      cur = a.value;
    }
  }
  const layers: RegionSwap[] = [];
  if (cur.k === 'call' && cur.name === 'layer' && cur.args.length >= 2 && allPositional(cur.args)) {
    for (const a of cur.args.slice(1)) {
      const v = a.value;
      if (v.k !== 'call' || v.name !== 'only' || v.args.length !== 2 || !allPositional(v.args)) {
        return null;
      }
      const [p, region] = v.args;
      if (p === undefined || region === undefined || region.value.k !== 'word') {
        return null;
      }
      layers.push({ pose: p.value, region: region.value.w });
    }
    const first = cur.args[0];
    if (first === undefined) {
      return null;
    }
    cur = first.value;
  }
  let mirror = false;
  if (cur.k === 'call' && cur.name === 'mirror' && cur.args.length === 1 && allPositional(cur.args)) {
    const inner = cur.args[0];
    if (inner === undefined) {
      return null;
    }
    mirror = true;
    cur = inner.value;
  }
  if (cur.k === 'word') {
    const base = lib.resolve(cur.w);
    return base === undefined ? null : { base, args: new Map(), mirror, layers, blend };
  }
  if (cur.k !== 'call') {
    return null;
  }
  const def = lib.get(cur.name);
  if (def === undefined) {
    return null;
  }
  const args = new Map<string, PoseExpr>();
  let pos = 0;
  for (const a of cur.args) {
    if (a.name === null) {
      const p = def.params[pos];
      pos++;
      if (p === undefined) {
        return null;
      }
      args.set(p.name, a.value);
    } else {
      if (!def.params.some((p) => p.name === a.name)) {
        return null;
      }
      args.set(a.name, a.value);
    }
  }
  return { base: def.name, args, mirror, layers, blend };
}

/** Is the remix only the base pose with arguments (no mirror, swaps or blend)? */
export function isPlainRemix(r: Remix): boolean {
  return !r.mirror && r.layers.length === 0 && r.blend === null;
}
