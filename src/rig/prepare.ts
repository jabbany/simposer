// Preparing a rigged model for posing, once per loaded model (the template its
// figures are cloned from). See docs/posing-and-contact.md.
//
// 0. Bind pose. A file's node transforms hold whatever pose the armature was
//    in when it was exported, which is not always its rest pose: the
//    Quaternius characters come in mid-stride, one foot forward and turned.
//    The bind pose (the pose the mesh was skinned in, stored as the inverse
//    bind matrices) is the true rest pose, so the bones are put back into it
//    first, as three.js's Skeleton.pose() does. Done by hand here because
//    pose() ignores any transform above the root bone (Mixamo's 0.01-scaled
//    Armature node), which would shrink the skeleton.
//
// 1. Canonical hierarchy. The solver poses a fixed chain (hips > thigh >
//    shin > foot > toes, upper arm > forearm > hand). Some rigs differ: 3ds
//    Max Biped skeletons (Rocketbox) hang the thighs from the first spine
//    bone unless "Triangle Pelvis" was on, so turning the chest swings the
//    legs, and the collarbones from the neck, so turning the head swings
//    the shoulders; IK-style game rigs (Quaternius) hang the feet from the root, so
//    they stay put while the legs bend. Such bones are re-parented under the
//    bone the solver expects, keeping their world transform, as exporters do
//    for game engines. Skinning is unaffected: bind matrices are world-space.
//
// 2. Skirt bones for loose garments. Long robes, dresses and coats are often
//    skinned to the legs, so a stride tears them down the middle. Without a
//    cloth simulation, the usual fix is to move the garment's weights from the
//    legs to separate skirt bones that follow the legs only partly. Here two
//    bones are added: one at the hips that turns by the average of the two
//    thighs (like a "copy rotation, influence 0.5" constraint from each), and
//    one at the knees, its child, turning by the average of the two shins.
//    Garment vertices are the leg-weighted ones well away from the leg bones,
//    or weighted to both legs at once below the crotch (a real leg never
//    is). A mesh island that is largely loose cloth (about a third of its leg
//    vertices) moves whole, so a garment's layers move together, and the
//    selection is smoothed over the mesh so the change of bones has no seam.
//    A model with only a few such vertices is left alone.

import { Bone, Matrix4, Skeleton, Uint16BufferAttribute, Float32BufferAttribute, Vector3 } from 'three';
import type { BufferAttribute, Object3D, SkinnedMesh } from 'three';
import type { BoneMap } from './boneMap.ts';

/** The parent each limb bone must have for the solver. */
const EXPECTED_PARENT: [string, string][] = (['l', 'r'] as const).flatMap((s): [string, string][] => [
  // Biped hangs the collarbones from the neck: turning or nodding the head
  // then swung the shoulders with it. A collarbone joins the chest
  [`${s}_clavicle`, 'chest'],
  [`${s}_thigh`, 'hips'],
  [`${s}_shin`, `${s}_thigh`],
  [`${s}_foot`, `${s}_shin`],
  [`${s}_toes`, `${s}_foot`],
  [`${s}_forearm`, `${s}_upperarm`],
  [`${s}_hand`, `${s}_forearm`],
]);

export const SKIRT_UPPER = 'simposer_skirt_upper';
export const SKIRT_LOWER = 'simposer_skirt_lower';

/** Canonical bones whose average rotation a skirt bone follows (kept in userData.skirt). */
export type SkirtDrivers = [string, string];

function isAncestor(a: Object3D, b: Object3D): boolean {
  let p = b.parent;
  while (p !== null) {
    if (p === a) {
      return true;
    }
    p = p.parent;
  }
  return false;
}

/**
 * Put every skinned bone back into its bind pose. Returns how many bones
 * moved noticeably (more than 0.1% of the model's size).
 */
export function resetToBindPose(root: Object3D): number {
  root.updateMatrixWorld(true);
  // world matrix of each bone in the bind pose: with attached binding, the
  // skin is undeformed when boneWorld * boneInverse * bindMatrix equals the
  // mesh's world matrix
  const bindWorld = new Map<Object3D, Matrix4>();
  root.traverse((o) => {
    const mesh = o as SkinnedMesh;
    if (mesh.isSkinnedMesh !== true) {
      return;
    }
    const base = mesh.matrixWorld.clone().multiply(mesh.bindMatrixInverse);
    mesh.skeleton.bones.forEach((bone, i) => {
      const inv = mesh.skeleton.boneInverses[i];
      if (inv !== undefined && !bindWorld.has(bone)) {
        bindWorld.set(bone, base.clone().multiply(inv.clone().invert()));
      }
    });
  });
  if (bindWorld.size === 0) {
    return 0;
  }
  let size = 0;
  for (const m of bindWorld.values()) {
    size = Math.max(size, new Vector3().setFromMatrixPosition(m).length());
  }
  const tol = Math.max(1e-9, size * 1e-3);
  let moved = 0;
  const before = new Vector3();
  const after = new Vector3();
  const local = new Matrix4();
  const bones: Object3D[] = [];
  root.traverse((o) => {
    if (bindWorld.has(o)) {
      bones.push(o); // pre-order: parents before children
    }
  });
  for (const bone of bones) {
    const w = bindWorld.get(bone);
    const parent = bone.parent;
    if (w === undefined || parent === null) {
      continue;
    }
    before.setFromMatrixPosition(bone.matrixWorld);
    after.setFromMatrixPosition(w);
    if (before.distanceTo(after) > tol) {
      moved++;
    }
    local.copy(parent.matrixWorld).invert().multiply(w);
    local.decompose(bone.position, bone.quaternion, bone.scale);
    bone.updateMatrixWorld(true);
  }
  root.updateMatrixWorld(true);
  return moved;
}

/** Re-parent limb bones that hang from the wrong bone. Returns what was moved. */
export function normalizeHierarchy(root: Object3D, map: BoneMap): string[] {
  root.updateMatrixWorld(true);
  const objOf = (canon: string): Object3D | undefined => {
    const name = map[canon];
    return name === undefined ? undefined : root.getObjectByName(name);
  };
  const canonOfObj = new Map<Object3D, string>();
  for (const canon of Object.keys(map)) {
    const o = objOf(canon);
    if (o !== undefined) {
      canonOfObj.set(o, canon);
    }
  }
  const moved: string[] = [];
  for (const [canon, parentCanon] of EXPECTED_PARENT) {
    const o = objOf(canon);
    const p = objOf(parentCanon);
    if (o === undefined || p === undefined || isAncestor(o, p)) {
      continue;
    }
    let nearest: string | null = null;
    for (let a = o.parent; a !== null; a = a.parent) {
      const c = canonOfObj.get(a);
      if (c !== undefined) {
        nearest = c;
        break;
      }
    }
    if (nearest !== parentCanon) {
      p.attach(o);
      moved.push(`${canon}: ${nearest ?? 'none'} -> ${parentCanon}`);
    }
  }
  root.updateMatrixWorld(true);
  return moved;
}

function smoothstep(a: number, b: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

function segmentDistance(p: Vector3, a: Vector3, b: Vector3): number {
  const ab = b.clone().sub(a);
  const t = Math.max(0, Math.min(1, p.clone().sub(a).dot(ab) / Math.max(1e-12, ab.lengthSq())));
  return p.distanceTo(a.clone().add(ab.multiplyScalar(t)));
}

/**
 * Add skirt bones and move loose-garment weights onto them. Returns the
 * number of vertices moved (0 when the model has no loose garment, in which
 * case nothing is added).
 */
export function addSkirtBones(root: Object3D, map: BoneMap): number {
  root.updateMatrixWorld(true);
  const objOf = (canon: string): Object3D | undefined => {
    const name = map[canon];
    return name === undefined ? undefined : root.getObjectByName(name);
  };
  const hips = objOf('hips');
  const lThigh = objOf('l_thigh');
  const rThigh = objOf('r_thigh');
  const lShin = objOf('l_shin');
  const rShin = objOf('r_shin');
  const lFoot = objOf('l_foot');
  const rFoot = objOf('r_foot');
  if (hips === undefined || lThigh === undefined || rThigh === undefined || lShin === undefined || rShin === undefined || lFoot === undefined || rFoot === undefined) {
    return 0;
  }
  const wp = (o: Object3D): Vector3 => new Vector3().setFromMatrixPosition(o.matrixWorld);
  const hipL = wp(lThigh);
  const hipR = wp(rThigh);
  const kneeL = wp(lShin);
  const kneeR = wp(rShin);
  const ankleL = wp(lFoot);
  const ankleR = wp(rFoot);
  const legLength = (hipL.distanceTo(kneeL) + kneeL.distanceTo(ankleL) + hipR.distanceTo(kneeR) + kneeR.distanceTo(ankleR)) / 2;
  // a trouser leg stays within about 0.15 leg lengths of its bones (12 cm on
  // an adult); a robe's hem is 0.3 or more
  const r0 = 0.15 * legLength;
  const r1 = 0.25 * legLength;
  const segments: [Vector3, Vector3][] = [[hipL, kneeL], [kneeL, ankleL], [hipR, kneeR], [kneeR, ankleR]];
  // how far down the legs a point is, 0 at the hip joints, 1 at the ankles
  const hipMid = hipL.clone().add(hipR).multiplyScalar(0.5);
  const down = ankleL.clone().add(ankleR).multiplyScalar(0.5).sub(hipMid);
  const legSpan = Math.max(1e-9, down.length());
  down.normalize();
  const along = (p: Vector3): number => p.clone().sub(hipMid).dot(down) / legSpan;

  const meshes: SkinnedMesh[] = [];
  root.traverse((o) => {
    if ((o as SkinnedMesh).isSkinnedMesh === true) {
      meshes.push(o as SkinnedMesh);
    }
  });

  interface Plan {
    mesh: SkinnedMesh;
    factor: Float32Array;
    role: Int8Array[]; // per influence slot: 0 other, 1 thigh, 2 shin
  }
  const plans: Plan[] = [];
  let moved = 0;
  const v = new Vector3();
  for (const mesh of meshes) {
    const si = mesh.geometry.getAttribute('skinIndex') as BufferAttribute | undefined;
    const sw = mesh.geometry.getAttribute('skinWeight') as BufferAttribute | undefined;
    if (si === undefined || sw === undefined) {
      continue;
    }
    // bone index -> role and side
    const roleOf = mesh.skeleton.bones.map((b) => (b === lThigh || b === rThigh ? 1 : b === lShin || b === rShin ? 2 : 0));
    const sideOf = mesh.skeleton.bones.map((b) => (b === lThigh || b === lShin ? -1 : b === rThigh || b === rShin ? 1 : 0));
    const n = si.count;
    const factor = new Float32Array(n);
    const isLeg = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      let legW = 0;
      let l = 0;
      let r = 0;
      for (let k = 0; k < 4; k++) {
        const b = si.getComponent(i, k);
        const w = sw.getComponent(i, k);
        if ((roleOf[b] ?? 0) !== 0) {
          legW += w;
          if ((sideOf[b] ?? 0) < 0) {
            l += w;
          } else {
            r += w;
          }
        }
      }
      if (legW < 0.01) {
        continue;
      }
      isLeg[i] = 1;
      mesh.getVertexPosition(i, v);
      v.applyMatrix4(mesh.matrixWorld);
      let d = Infinity;
      for (const [a, b] of segments) {
        d = Math.min(d, segmentDistance(v, a, b));
      }
      // weighted to both legs well below the crotch: cloth spanning the gap
      // (a trouser crotch is weighted to both legs too, but only up high)
      const spans = Math.min(l, r) > 0.05 && along(v) > 0.25;
      factor[i] = spans ? 1 : smoothstep(r0, r1, d);
    }
    // smooth the selection over the mesh: neighbours by triangle, with
    // vertices at the same position (split seams) joined
    const pos = mesh.geometry.getAttribute('position') as BufferAttribute;
    const key = (i: number): string => `${pos.getX(i).toFixed(4)},${pos.getY(i).toFixed(4)},${pos.getZ(i).toFixed(4)}`;
    const weld = new Map<string, number>();
    const canon = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      const k = key(i);
      const c = weld.get(k);
      if (c === undefined) {
        weld.set(k, i);
        canon[i] = i;
      } else {
        canon[i] = c;
      }
    }
    const nbrs = new Map<number, Set<number>>();
    const link = (a: number, b: number): void => {
      const ca = canon[a] ?? a;
      const cb = canon[b] ?? b;
      if (ca === cb) {
        return;
      }
      (nbrs.get(ca) ?? nbrs.set(ca, new Set()).get(ca))?.add(cb);
      (nbrs.get(cb) ?? nbrs.set(cb, new Set()).get(cb))?.add(ca);
    };
    const index = mesh.geometry.getIndex();
    const triCount = index !== null ? index.count / 3 : n / 3;
    for (let t = 0; t < triCount; t++) {
      const a = index !== null ? index.getX(t * 3) : t * 3;
      const b = index !== null ? index.getX(t * 3 + 1) : t * 3 + 1;
      const c = index !== null ? index.getX(t * 3 + 2) : t * 3 + 2;
      if (isLeg[a] === 1 || isLeg[b] === 1 || isLeg[c] === 1) {
        link(a, b);
        link(b, c);
        link(c, a);
      }
    }
    // welded vertices share one factor (the largest)
    const welded = new Float32Array(n);
    const weldedLeg = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const c = canon[i] ?? i;
      welded[c] = Math.max(welded[c] ?? 0, factor[i] ?? 0);
      if (isLeg[i] === 1) {
        weldedLeg[c] = 1;
      }
    }
    // a garment layer moves as one piece: an island of the mesh that is
    // mostly loose cloth goes to the skirt bones whole, so that its parts
    // near the legs (the waist of a dress under a cape) do not stay on the
    // legs and poke through the layers over them
    const island = new Int32Array(n).fill(-1);
    let islands = 0;
    for (const start of nbrs.keys()) {
      if ((island[start] ?? -1) >= 0) {
        continue;
      }
      const members: number[] = [];
      const stack = [start];
      island[start] = islands;
      while (stack.length > 0) {
        const c = stack.pop() ?? start;
        members.push(c);
        for (const o of nbrs.get(c) ?? []) {
          if ((island[o] ?? -1) < 0) {
            island[o] = islands;
            stack.push(o);
          }
        }
      }
      let leg = 0;
      let loose = 0;
      for (const c of members) {
        if (weldedLeg[c] === 1) {
          leg++;
          if ((welded[c] ?? 0) > 0.5) {
            loose++;
          }
        }
      }
      if (loose > 30 && loose > 0.3 * leg) {
        for (const c of members) {
          if (weldedLeg[c] === 1) {
            welded[c] = 1;
          }
        }
      }
      islands++;
    }
    for (let pass = 0; pass < 4; pass++) {
      const next = welded.slice();
      for (const [c, set] of nbrs) {
        let sum = 0;
        for (const o of set) {
          sum += welded[o] ?? 0;
        }
        next[c] = Math.max(welded[c] ?? 0, sum / Math.max(1, set.size));
      }
      welded.set(next);
    }
    let count = 0;
    for (let i = 0; i < n; i++) {
      factor[i] = isLeg[i] === 1 ? (welded[canon[i] ?? i] ?? 0) : 0;
      if ((factor[i] ?? 0) > 0.5) {
        count++;
      }
    }
    moved += count;
    plans.push({ mesh, factor, role: [new Int8Array(roleOf)] });
  }
  // a few stray vertices (a cuff, a pocket) are not a garment: it takes at
  // least 60 vertices and 0.4% of the skinned mesh
  const totalVerts = plans.reduce((s, p) => s + p.factor.length, 0);
  if (moved < Math.max(60, 0.004 * totalVerts)) {
    return 0;
  }

  // the bones: at the middle of the hip joints and of the knees, unrotated
  // relative to the pelvis
  const upper = new Bone();
  upper.name = SKIRT_UPPER;
  upper.userData['skirt'] = ['l_thigh', 'r_thigh'] satisfies SkirtDrivers;
  hips.add(upper);
  upper.position.copy(hips.worldToLocal(hipL.clone().add(hipR).multiplyScalar(0.5)));
  hips.updateMatrixWorld(true);
  const lower = new Bone();
  lower.name = SKIRT_LOWER;
  lower.userData['skirt'] = ['l_shin', 'r_shin'] satisfies SkirtDrivers;
  upper.add(lower);
  lower.position.copy(upper.worldToLocal(kneeL.clone().add(kneeR).multiplyScalar(0.5)));
  root.updateMatrixWorld(true);

  for (const { mesh, factor, role } of plans) {
    const roleOf = role[0] ?? new Int8Array(0);
    const si = mesh.geometry.getAttribute('skinIndex') as BufferAttribute;
    const sw = mesh.geometry.getAttribute('skinWeight') as BufferAttribute;
    const sk = mesh.skeleton;
    // inverse bind matrices of the new bones, in the same frame as the
    // existing ones (whatever global placement the model was bound in)
    const hipsIdx = sk.bones.indexOf(hips as Bone);
    const ref = hipsIdx >= 0 ? sk.bones[hipsIdx] : sk.bones[0];
    const refInv = hipsIdx >= 0 ? sk.boneInverses[hipsIdx] : sk.boneInverses[0];
    if (ref === undefined || refInv === undefined) {
      continue;
    }
    const correction = ref.matrixWorld.clone().multiply(refInv);
    const invFor = (b: Bone): Matrix4 => b.matrixWorld.clone().invert().multiply(correction);
    const upperIdx = sk.bones.length;
    const lowerIdx = upperIdx + 1;
    const bones = [...sk.bones, upper, lower];
    const inverses = [...sk.boneInverses, invFor(upper), invFor(lower)];
    mesh.bind(new Skeleton(bones, inverses), mesh.bindMatrix);

    const n = si.count;
    const idx = new Uint16Array(n * 4);
    const wts = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) {
      const f = factor[i] ?? 0;
      const acc = new Map<number, number>();
      for (let k = 0; k < 4; k++) {
        const b = si.getComponent(i, k);
        const w = sw.getComponent(i, k);
        if (w <= 0) {
          continue;
        }
        const r = roleOf[b] ?? 0;
        if (r !== 0 && f > 0) {
          acc.set(b, (acc.get(b) ?? 0) + w * (1 - f));
          const to = r === 1 ? upperIdx : lowerIdx;
          acc.set(to, (acc.get(to) ?? 0) + w * f);
        } else {
          acc.set(b, (acc.get(b) ?? 0) + w);
        }
      }
      const top = [...acc].sort((a, b) => b[1] - a[1]).slice(0, 4);
      const sum = top.reduce((s, [, w]) => s + w, 0) || 1;
      top.forEach(([b, w], k) => {
        idx[i * 4 + k] = b;
        wts[i * 4 + k] = w / sum;
      });
    }
    mesh.geometry.setAttribute('skinIndex', new Uint16BufferAttribute(idx, 4));
    mesh.geometry.setAttribute('skinWeight', new Float32BufferAttribute(wts, 4));
  }
  return moved;
}
