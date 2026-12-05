// The solver's working pose: local rotations per canonical bone, forward
// kinematics, and landmark positions. Shared by the staged solver
// (solve.ts) and the full-body refinement (fullBody.ts).
//
// Notation: L(b) is a bone's local rotation in zero-frame terms, R(b) is the
// accumulated rotation from the zero pose (R(b) = R(parent) * L(b)), and the
// final bone rotation is Q(b) = R(b) * C(b) * restQuat(b).

import { Quaternion, Vector3 } from 'three';
import type { RigData } from './rigData.ts';
import { LANDMARK_BY_NAME } from './landmarks.ts';

export type Side = 'l' | 'r';

export interface Landmark {
  pos: Vector3;
  normal: Vector3 | null;
}

export class PoseState {
  readonly L = new Map<string, Quaternion>();
  readonly R = new Map<string, Quaternion>();
  readonly P = new Map<string, Vector3>();
  readonly delta = new Vector3();
  readonly rig: RigData;
  constructor(rig: RigData) {
    this.rig = rig;
  }

  local(b: string): Quaternion {
    return this.L.get(b) ?? new Quaternion();
  }

  /** rest-to-pose rotation D(b) = R(b) C(b) per skin bone, for the current pose */
  private skinQ: Quaternion[] | null = null;
  /** turn and pivot of each half-joint helper bone, for the current pose */
  private helperT: { d: Quaternion; pivot: Vector3 }[] | null = null;

  fk(): void {
    this.skinQ = null;
    this.helperT = null;
    for (const name of this.rig.order) {
      const b = this.rig.bones.get(name);
      if (b === undefined) {
        continue;
      }
      const l = this.local(name);
      if (b.parent === null) {
        this.R.set(name, l.clone());
        this.P.set(name, b.restPos.clone().add(this.delta));
        continue;
      }
      const pr = this.R.get(b.parent) ?? new Quaternion();
      const pp = this.P.get(b.parent) ?? new Vector3();
      this.R.set(name, pr.clone().multiply(l));
      this.P.set(name, pp.clone().add(b.zeroOffset.clone().applyQuaternion(pr)));
    }
  }

  rotOf(b: string): Quaternion {
    return this.R.get(b) ?? new Quaternion();
  }

  posOf(b: string): Vector3 {
    return this.P.get(b) ?? new Vector3();
  }

  /** Joint or end point (e.g. head_end) position. */
  pointOf(name: string): Vector3 | undefined {
    if (this.P.has(name)) {
      return this.P.get(name);
    }
    const e = this.rig.ends.get(name);
    if (e === undefined) {
      return undefined;
    }
    return this.posOf(e.bone).clone().add(e.zeroOffset.clone().applyQuaternion(this.rotOf(e.bone)));
  }

  /**
   * Bone a joint or end point moves rigidly with. A joint moves with its own
   * bone too: the bone's turn about its own joint leaves the joint in place.
   */
  boneOfPoint(name: string): string | undefined {
    if (this.P.has(name)) {
      return name;
    }
    return this.rig.ends.get(name)?.bone;
  }

  /** The canonical bone a landmark is attached to on this rig. */
  landmarkBone(name: string): string | undefined {
    return LANDMARK_BY_NAME.get(name)?.bones.find((b) => this.rig.bones.has(b));
  }

  landmark(name: string): Landmark | undefined {
    const def = LANDMARK_BY_NAME.get(name);
    if (def === undefined) {
      return undefined;
    }
    const bone = def.bones.find((b) => this.rig.bones.has(b));
    if (bone === undefined) {
      return undefined;
    }
    const r = this.rotOf(bone);
    const pos = this.posOf(bone).clone().add(def.offset(this.rig, bone).applyQuaternion(r));
    const normal = def.normal === null ? null : def.normal.clone().applyQuaternion(r).normalize();
    return { pos, normal };
  }

  has(b: string): boolean {
    return this.rig.bones.has(b);
  }

  /**
   * Position of skin sample i in the current pose: the vertex skinned by the
   * solver's own bones (linear blend of its canonical bones).
   */
  skinPoint(i: number): Vector3 {
    const skin = this.rig.skin;
    if (this.skinQ === null) {
      this.skinQ = skin.bones.map((name) => {
        const b = this.rig.bones.get(name);
        return b === undefined ? new Quaternion() : this.rotOf(name).clone().multiply(b.C);
      });
    }
    const out = new Vector3();
    const s = skin.samples[i];
    if (s === undefined) {
      return out;
    }
    if (this.helperT === null) {
      this.helperT = skin.helpers.map((h) => {
        const dp = this.skinQ?.[h.parent] ?? new Quaternion();
        const dc = this.skinQ?.[h.child] ?? new Quaternion();
        const parentName = skin.bones[h.parent] ?? '';
        const parentRest = this.rig.bones.get(parentName)?.restPos ?? new Vector3();
        // half of the child's turn relative to the parent, in the helper's frame
        const m = dp.clone().invert().multiply(dc);
        const half = new Quaternion().slerp(m, 0.5);
        const d = dp.clone().multiply(h.g).multiply(half).multiply(h.g.clone().invert());
        const pivot = h.pivot.clone().sub(parentRest).applyQuaternion(dp).add(this.posOf(parentName));
        return { d, pivot };
      });
    }
    const t = new Vector3();
    for (let k = 0; k < s.bones.length; k++) {
      const bi = s.bones[k] ?? 0;
      const local = s.local[k];
      if (local === undefined) {
        continue;
      }
      if (bi < 0) {
        const h = this.helperT[-bi - 1];
        if (h === undefined) {
          continue;
        }
        t.copy(local).applyQuaternion(h.d).add(h.pivot);
      } else {
        const d = this.skinQ[bi];
        if (d === undefined) {
          continue;
        }
        t.copy(local).applyQuaternion(d).add(this.posOf(skin.bones[bi] ?? ''));
      }
      out.addScaledVector(t, s.weights[k] ?? 0);
    }
    return out;
  }

  /** The bone a skin sample moves with most (for Jacobians). */
  skinBone(i: number): string {
    const skin = this.rig.skin;
    const s = skin.samples[i];
    if (s === undefined || s.bones.length === 0) {
      return 'hips';
    }
    let best = 0;
    for (let k = 1; k < s.weights.length; k++) {
      if ((s.weights[k] ?? 0) > (s.weights[best] ?? 0)) {
        best = k;
      }
    }
    const bi = s.bones[best] ?? 0;
    // a helper vertex moves with the parent and half of the child's turn:
    // the child's chain covers both
    const index = bi < 0 ? (skin.helpers[-bi - 1]?.child ?? 0) : bi;
    return skin.bones[index] ?? 'hips';
  }

  /** Set a bone's world-from-zero rotation, expressed as its local rotation. */
  setWorld(b: string, Rw: Quaternion): void {
    const parent = this.rig.bones.get(b)?.parent ?? null;
    const Rp = parent === null ? new Quaternion() : this.rotOf(parent);
    this.L.set(b, Rp.clone().invert().multiply(Rw));
  }
}
