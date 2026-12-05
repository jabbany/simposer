// Body volumes for self-collision: capsules along limb and trunk segments,
// measured from the mesh (RigData.capsules), and spheres for the belly and
// chest. Geometry only; the solvers decide how to resolve contact.

import type { Quaternion, Vector3 } from 'three';
import type { RigData } from './rigData.ts';
import { PoseState } from './poseState.ts';
import type { Side } from './poseState.ts';

export interface Capsule {
  /** the shape's name: a canonical bone, or 'sphere:belly' / 'sphere:chest' */
  name: string;
  /** the bone the shape moves rigidly with */
  bone: string;
  a: Vector3;
  b: Vector3;
  r: number;
}

/** skin compresses a little where limbs touch */
export const COLLISION_MARGIN = 0.004;

/**
 * Soft-tissue volumes in front of the trunk (belly, chest) as spheres whose
 * front surface is the body surface. Capsules along the spine cannot model
 * the belly a flexed thigh presses against, because they also reach the hip
 * joint itself.
 */
const TRUNK_SPHERES: Record<string, { landmark: string; radius: number }> = {
  'sphere:belly': { landmark: 'belly', radius: 0.1 },
  'sphere:chest': { landmark: 'chest', radius: 0.1 },
};

export function capsuleOf(st: PoseState, name: string): Capsule | null {
  const sphere = TRUNK_SPHERES[name];
  if (sphere !== undefined) {
    const lm = st.landmark(sphere.landmark);
    const bone = st.landmarkBone(sphere.landmark);
    if (lm === undefined || lm.normal === null || bone === undefined) {
      return null;
    }
    const r = sphere.radius * (st.rig.height / 1.75);
    const c = lm.pos.clone().sub(lm.normal.clone().multiplyScalar(r));
    return { name, bone, a: c, b: c.clone(), r };
  }
  const c = st.rig.capsules.get(name);
  if (c === undefined || !st.P.has(name)) {
    return null;
  }
  const b = st.pointOf(c.to);
  if (b === undefined) {
    return null;
  }
  const a = st.posOf(name).clone();
  return { name, bone: name, a, b: a.clone().lerp(b, c.length ?? 1), r: c.radius };
}

/** Closest points between segments p0-p1 and q0-q1. */
export function closestSegments(p0: Vector3, p1: Vector3, q0: Vector3, q1: Vector3): { pa: Vector3; pb: Vector3 } {
  const d1 = p1.clone().sub(p0);
  const d2 = q1.clone().sub(q0);
  const r = p0.clone().sub(q0);
  const a = d1.dot(d1);
  const e = d2.dot(d2);
  const f = d2.dot(r);
  let s = 0;
  let t = 0;
  if (a <= 1e-10 && e <= 1e-10) {
    return { pa: p0.clone(), pb: q0.clone() };
  }
  if (a <= 1e-10) {
    t = Math.max(0, Math.min(1, f / e));
  } else {
    const c = d1.dot(r);
    if (e <= 1e-10) {
      s = Math.max(0, Math.min(1, -c / a));
    } else {
      const b = d1.dot(d2);
      const denom = a * e - b * b;
      s = denom > 1e-10 ? Math.max(0, Math.min(1, (b * f - c * e) / denom)) : 0;
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = Math.max(0, Math.min(1, -c / a));
      } else if (t > 1) {
        t = 1;
        s = Math.max(0, Math.min(1, (b - c) / a));
      }
    }
  }
  return { pa: p0.clone().add(d1.multiplyScalar(s)), pb: q0.clone().add(d2.multiplyScalar(t)) };
}

export type Limb = { side: Side; kind: 'arm' | 'leg' };

export function limbOf(bone: string): Limb | null {
  const m = /^(l|r)_(upperarm|forearm|hand|thigh|shin|foot)$/.exec(bone);
  if (m === null) {
    return null;
  }
  const side = m[1] as Side;
  const kind = m[2] === 'upperarm' || m[2] === 'forearm' || m[2] === 'hand' ? 'arm' : 'leg';
  return { side, kind };
}

/** Pairs of segments that must not interpenetrate (adjacent parts excluded). */
export function collisionPairs(kind: 'arm' | 'leg'): [string, string][] {
  const pairs: [string, string][] = [];
  const torso = ['hips', 'spine', 'spine_mid', 'chest'];
  for (const s of ['l', 'r'] as const) {
    const o = s === 'l' ? 'r' : 'l';
    if (kind === 'arm') {
      for (const seg of ['forearm', 'hand']) {
        for (const t of [...torso, 'head', 'l_thigh', 'r_thigh']) {
          pairs.push([`${s}_${seg}`, t]);
        }
      }
      pairs.push([`${s}_upperarm`, 'head'], [`${s}_upperarm`, 'l_thigh'], [`${s}_upperarm`, 'r_thigh']);
      if (s === 'l') {
        for (const a of ['upperarm', 'forearm', 'hand']) {
          for (const b of ['forearm', 'hand']) {
            pairs.push([`l_${a}`, `r_${b}`]);
            if (a !== 'upperarm') {
              pairs.push([`l_${b}`, `r_${a}`]);
            }
          }
        }
      }
    } else {
      for (const seg of ['shin', 'foot']) {
        for (const t of ['spine', 'spine_mid', 'chest']) {
          pairs.push([`${s}_${seg}`, t]);
        }
      }
      pairs.push([`${s}_thigh`, 'spine_mid'], [`${s}_thigh`, 'chest']);
      for (const seg of ['thigh', 'shin']) {
        pairs.push([`${s}_${seg}`, 'sphere:belly'], [`${s}_${seg}`, 'sphere:chest']);
      }
      if (s === 'l') {
        for (const a of ['thigh', 'shin', 'foot']) {
          for (const b of ['shin', 'foot']) {
            pairs.push([`l_${a}`, `${o}_${b}`]);
            if (a !== 'thigh') {
              pairs.push([`l_${b}`, `${o}_${a}`]);
            }
          }
        }
      }
    }
  }
  return pairs;
}

/** True for a pair of shapes on the two different legs. */
export function isLegLegPair(m: string, o: string): boolean {
  const a = limbOf(m);
  const b = limbOf(o);
  return a !== null && b !== null && a.kind === 'leg' && b.kind === 'leg' && a.side !== b.side;
}

/** How far two shapes overlap (positive) or are apart (negative), less the margin. */
export function overlapOf(st: PoseState, m: string, o: string): number | null {
  const A = capsuleOf(st, m);
  const B = capsuleOf(st, o);
  if (A === null || B === null) {
    return null;
  }
  const { pa, pb } = closestSegments(A.a, A.b, B.a, B.b);
  return A.r + B.r - COLLISION_MARGIN - pa.distanceTo(pb);
}

const restOverlapCache = new WeakMap<RigData, Map<string, number>>();

/**
 * How far each pair of leg shapes already overlaps in the zero pose
 * (standing straight). Shapes are measured from the skin, so loose clothing
 * (baggy trousers, a tool belt) can make them touch at rest; that much
 * contact is allowed, and a pair pushes only when it comes closer than it
 * is at rest. Physics engines do the same for ragdolls: Unreal's physics
 * asset tool disables collision between bodies that overlap in the
 * reference pose. Here the pair keeps colliding past that point, so a thigh
 * folded up still stops at the belly.
 *
 * Only leg pairs: hanging arms overlap the trunk at rest on most bodies,
 * and allowing that would let crossed arms sink into a heavy belly.
 */
/**
 * A solved figure's body as capsules in its character space: every bone
 * capsule of the rig and the trunk spheres, from the solver's output (bone
 * rotations relative to the rest pose, and the hips' move). Another figure's
 * hands keep out of these (SolveInput.others).
 */
export function bodyCapsules(rig: RigData, quats: Map<string, Quaternion>, hipsDelta: Vector3): Capsule[] {
  const st = new PoseState(rig);
  for (const name of rig.order) {
    const b = rig.bones.get(name);
    const q = quats.get(name);
    if (b === undefined || q === undefined) {
      continue;
    }
    // the solver's rotation from the zero pose, recovered from the bone's
    const R = q.clone().multiply(b.restQuat.clone().invert()).multiply(b.C.clone().invert());
    st.R.set(name, R);
    const pr = b.parent === null ? null : (st.R.get(b.parent) ?? null);
    st.L.set(name, pr === null ? R.clone() : pr.clone().invert().multiply(R));
  }
  st.delta.copy(hipsDelta);
  st.fk();
  const out: Capsule[] = [];
  for (const name of [...rig.capsules.keys(), ...Object.keys(TRUNK_SPHERES)]) {
    const c = capsuleOf(st, name);
    if (c !== null) {
      out.push(c);
    }
  }
  return out;
}

export function restOverlaps(rig: RigData): Map<string, number> {
  const cached = restOverlapCache.get(rig);
  if (cached !== undefined) {
    return cached;
  }
  const st = new PoseState(rig);
  st.fk();
  const out = new Map<string, number>();
  for (const [m, o] of collisionPairs('leg')) {
    const overlap = overlapOf(st, m, o);
    if (overlap !== null && overlap > 0) {
      out.set(`${m}|${o}`, overlap);
    }
  }
  restOverlapCache.set(rig, out);
  return out;
}
