// A posable instance of a humanoid model. Measures the model's rest pose,
// normalizes it into character space (faces +Z, feet on y=0, target height),
// and applies solver output to the actual bones.

import { Box3, Group, Matrix3, Matrix4, Quaternion, Vector3 } from 'three';
import type { BufferAttribute, Object3D, SkinnedMesh } from 'three';
import { CANON_BONES, CANON_BY_NAME, CANON_ENDS } from './canon.ts';
import type { BoneMap } from './boneMap.ts';
import { missingRequired } from './boneMap.ts';
import { SKIRT_UPPER } from './prepare.ts';
import type { ContactSet, RigBoneData, RigData, RigEndData } from '../pose/rigData.ts';
import type { SolveOutput } from '../pose/solve.ts';

function frame(primary: Vector3, secondaryRef: Vector3): Quaternion {
  const y = primary.clone().normalize();
  let z = secondaryRef.clone().sub(y.clone().multiplyScalar(secondaryRef.dot(y)));
  if (z.lengthSq() < 1e-6) {
    const alt = Math.abs(y.y) > 0.9 ? new Vector3(0, 0, 1) : new Vector3(0, 1, 0);
    z = alt.sub(y.clone().multiplyScalar(alt.dot(y)));
  }
  z.normalize();
  const x = new Vector3().crossVectors(y, z).normalize();
  return new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, z));
}

/** Segments approximated by capsules for self-collision, with the end they run to. */
const CAPSULE_SEGMENTS: [string, string[]][] = [
  ['hips', ['spine', 'spine_mid', 'chest']],
  ['spine', ['spine_mid', 'chest', 'neck']],
  ['spine_mid', ['chest', 'neck']],
  ['chest', ['neck']],
  ['head', ['head_end']],
  ...(['l', 'r'] as const).flatMap((s): [string, string[]][] => [
    [`${s}_upperarm`, [`${s}_forearm`]],
    [`${s}_forearm`, [`${s}_hand`]],
    [`${s}_hand`, [`${s}_middle1`, `${s}_index1`, `${s}_hand_end`]],
    [`${s}_thigh`, [`${s}_shin`]],
    [`${s}_shin`, [`${s}_foot`]],
    [`${s}_foot`, [`${s}_toes`, `${s}_toes_end`]],
  ]),
];

/** Ball of a foot without toes: this fraction of the way from heel to toe tip (heel to ball is about 70% of a foot). */
const BALL_ALONG = 0.7;

/** Torso segments whose capsule radius is the body's depth, not its width. */
const DEPTH_CAPSULES = new Set(['spine_mid', 'chest']);
/** Canonical bones of the pelvis and spine (for gear hanging from the waist). */
const TORSO_BONES = new Set(['hips', 'spine', 'spine_mid', 'chest']);
/**
 * Pelvis or spine skin this far (share of 1.75 m) below the hip joints is
 * gear hanging from the waist, not body (see analyzeSkin).
 */
const HANGING_GEAR_BELOW = 0.15;
/**
 * Pelvis skin below the hip joints and this far (share of 1.75 m) beyond
 * them sideways is gear on a belt (holsters and hammers reach 13 to 15 cm;
 * hips and clothing stay within 9 cm on the bundled models).
 */
const BELT_GEAR_SIDE = 0.11;
/** Pelvis skin this far (share of 1.75 m) beyond the hip joints sideways is not sat on. */
const SEAT_SIDE_MARGIN = 0.09;

/**
 * Spacing of the solver's skin samples per region, as a share of the
 * figure's height scale (1.75 m): one vertex kept per cell of this size.
 * Fine where a contact's lowest point matters (feet, hands), coarser on the
 * body, which only has to stay out of the floor.
 */
const SKIN_CELL: Record<ContactSet, number> = {
  l_foot: 0.006, r_foot: 0.006, l_hand: 0.012, r_hand: 0.012, seat: 0.015, body: 0.025,
};

function segmentDistance(p: Vector3, a: Vector3, b: Vector3): number {
  const ab = b.clone().sub(a);
  const t = Math.max(0, Math.min(1, p.clone().sub(a).dot(ab) / Math.max(1e-9, ab.lengthSq())));
  return p.distanceTo(a.clone().add(ab.multiplyScalar(t)));
}

export class RigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RigError';
  }
}

export class Rig {
  /** placed in the world by the scene; its local space is character space */
  readonly root: Group;
  readonly data: RigData;
  private readonly inner: Group;
  private readonly boneObjs = new Map<string, Object3D>();
  private readonly objToCanon = new Map<Object3D, string>();
  private readonly hipsParentInv: Matrix3;
  private readonly hipsRestLocal: Vector3;
  private readonly helpers: { helper: Object3D; child: Object3D; helperRest: Quaternion; childRestInv: Quaternion }[] = [];
  /** skirt bones (see prepare.ts): each turns by the average of two canonical bones */
  private readonly skirts = new Map<Object3D, { a: string; b: string; restQ: Quaternion }>();
  /** sampled skin vertices by body region, for measuring contact with the ground */
  private readonly contact = new Map<ContactSet, { mesh: SkinnedMesh; index: number }[]>();

  constructor(model: Object3D, map: BoneMap, targetHeight: number) {
    const missing = missingRequired(map);
    if (missing.length > 0) {
      throw new RigError(`model is missing required bones: ${missing.join(', ')}`);
    }
    this.root = new Group();
    this.inner = new Group();
    this.inner.add(model);
    this.root.add(this.inner);
    for (const [canon, boneName] of Object.entries(map)) {
      const o = model.getObjectByName(boneName);
      if (o !== undefined) {
        this.boneObjs.set(canon, o);
        if (CANON_BY_NAME.has(canon)) {
          this.objToCanon.set(o, canon);
        }
      }
    }

    // --- orientation: face +Z, up +Y ---
    this.root.updateMatrixWorld(true);
    const wp = (canon: string): Vector3 => {
      const o = this.boneObjs.get(canon);
      if (o === undefined) {
        throw new RigError(`missing bone ${canon}`);
      }
      return new Vector3().setFromMatrixPosition(o.matrixWorld);
    };
    const up = wp('head').sub(wp('hips')).normalize();
    const leftRaw = wp('l_thigh').sub(wp('r_thigh')).add(wp('l_upperarm').sub(wp('r_upperarm')));
    const fwd = new Vector3().crossVectors(leftRaw, up).normalize();
    const left = new Vector3().crossVectors(up, fwd).normalize();
    const modelBasis = new Matrix4().makeBasis(left, up, fwd);
    this.inner.quaternion.setFromRotationMatrix(modelBasis).invert();
    this.root.updateMatrixWorld(true);

    // --- scale and position: feet on the ground, hips over the origin ---
    const box = new Box3().setFromObject(this.inner, true);
    const rawHeight = box.max.y - box.min.y;
    if (!(rawHeight > 1e-6)) {
      throw new RigError('model has no measurable height');
    }
    const k = targetHeight / rawHeight;
    const hips = wp('hips');
    this.inner.scale.setScalar(k);
    this.inner.position.set(-hips.x * k, -box.min.y * k, -hips.z * k);
    this.root.updateMatrixWorld(true);

    // --- rest data in character space ---
    const restPos = new Map<string, Vector3>();
    const restQuat = new Map<string, Quaternion>();
    const tmpS = new Vector3();
    for (const [canon, o] of this.boneObjs) {
      const p = new Vector3();
      const q = new Quaternion();
      o.matrixWorld.decompose(p, q, tmpS);
      restPos.set(canon, p);
      restQuat.set(canon, q);
    }
    model.traverse((o) => {
      const drivers = o.userData['skirt'] as unknown;
      if (Array.isArray(drivers) && drivers.length === 2 && typeof drivers[0] === 'string' && typeof drivers[1] === 'string') {
        const p = new Vector3();
        const q = new Quaternion();
        o.matrixWorld.decompose(p, q, tmpS);
        this.skirts.set(o, { a: drivers[0], b: drivers[1], restQ: q });
      }
    });

    const canonParent = (o: Object3D): string | null => {
      let p = o.parent;
      while (p !== null) {
        const c = this.objToCanon.get(p);
        if (c !== undefined) {
          return c;
        }
        p = p.parent;
      }
      return null;
    };

    const bones = new Map<string, RigBoneData>();
    const order: string[] = [];
    // CANON_BONES is listed parents-first for every supported hierarchy.
    for (const def of CANON_BONES) {
      const o = this.boneObjs.get(def.name);
      const pos = restPos.get(def.name);
      const quat = restQuat.get(def.name);
      if (o === undefined || pos === undefined || quat === undefined) {
        continue;
      }
      const parent = canonParent(o);
      const parentData = parent === null ? undefined : bones.get(parent);
      let C: Quaternion;
      if (def.zero.kind === 'inherit') {
        C = parentData?.C.clone() ?? new Quaternion();
      } else {
        const aimName = def.aim.find((a) => restPos.has(a));
        let dir: Vector3 | null = null;
        if (aimName !== undefined) {
          dir = (restPos.get(aimName) ?? pos).clone().sub(pos);
          if (dir.lengthSq() < 1e-10) {
            dir = null;
          }
        }
        if (dir === null && def.name === 'head') {
          // a head without an end bone is upright in a rest pose; continuing
          // the neck would tilt it, since necks lean forward at rest
          dir = new Vector3(...def.zero.dir);
        }
        if (dir === null) {
          // leaf without a child: assume it continues its parent's direction
          const pp = parent === null ? undefined : restPos.get(parent);
          dir = pp === undefined ? new Vector3(...def.zero.dir) : pos.clone().sub(pp);
        }
        const sec = new Vector3(...def.zero.secondary);
        const Fr = frame(dir, sec);
        const Fz = frame(new Vector3(...def.zero.dir), sec);
        C = Fz.multiply(Fr.invert());
      }
      const zeroOffset = parentData === undefined ? new Vector3() : pos.clone().sub(parentData.restPos).applyQuaternion(parentData.C);
      bones.set(def.name, { name: def.name, parent: parentData === undefined ? null : parent, restPos: pos, restQuat: quat, C, zeroOffset });
      order.push(def.name);
    }

    const ends = new Map<string, RigEndData>();
    for (const e of CANON_ENDS) {
      const o = this.boneObjs.get(e);
      const pos = restPos.get(e);
      if (o === undefined || pos === undefined) {
        continue;
      }
      const parent = canonParent(o);
      const pd = parent === null ? undefined : bones.get(parent);
      if (pd !== undefined && parent !== null) {
        ends.set(e, { bone: parent, zeroOffset: pos.clone().sub(pd.restPos).applyQuaternion(pd.C) });
      }
    }

    const headPos = restPos.get('head') ?? new Vector3();
    const headEnd = restPos.get('head_end');
    const headSize = headEnd !== undefined ? headEnd.distanceTo(headPos) : targetHeight * 0.12;
    const headData = bones.get('head');
    if (headEnd === undefined && headData !== undefined) {
      // a head without an end bone (Rocketbox): a crown point straight above
      // the head joint in the zero pose, so the head still gets a capsule and
      // a top for landmarks
      const zeroOffset = new Vector3(0, headSize, 0);
      ends.set('head_end', { bone: 'head', zeroOffset });
      restPos.set('head_end', headPos.clone().add(zeroOffset.clone().applyQuaternion(headData.C.clone().invert())));
    }
    const ankle = (s: 'l' | 'r'): number => Math.max(0.02, restPos.get(`${s}_foot`)?.y ?? 0.08);

    this.data = {
      bones, order, ends, height: targetHeight, headSize, ankleHeight: { l: ankle('l'), r: ankle('r') }, capsules: new Map(), soles: new Map(),
      skin: { bones: [], helpers: [], samples: [], regions: new Map() },
    };
    this.analyzeSkin(model, restPos);

    // helper "half joint" bones (see makehuman.ts) follow half of a joint's rotation
    model.traverse((o) => {
      const halfOf = o.userData['halfOf'] as string | undefined;
      const child = halfOf === undefined ? undefined : model.getObjectByName(halfOf);
      if (child !== undefined) {
        this.helpers.push({ helper: o, child, helperRest: o.quaternion.clone(), childRestInv: child.quaternion.clone().invert() });
      }
    });

    const hipsObj = this.boneObjs.get('hips');
    if (hipsObj === undefined || hipsObj.parent === null) {
      throw new RigError('hips bone has no parent');
    }
    this.hipsRestLocal = hipsObj.position.clone();
    this.hipsParentInv = new Matrix3().setFromMatrix4(hipsObj.parent.matrixWorld).invert();

    model.traverse((o) => {
      const m = o as { isSkinnedMesh?: boolean; frustumCulled: boolean };
      if (m.isSkinnedMesh === true) {
        m.frustumCulled = false;
      }
    });
  }

  /**
   * Classify skin vertices by the canonical bone that moves them most, then
   * (1) keep samples per region for contact measurement, (2) measure the
   * limb thickness around each bone segment for the collision capsules and
   * (3) measure the sole points of feet without a toes bone (RigData.soles).
   */
  private analyzeSkin(model: Object3D, restPos: Map<string, Vector3>): void {
    const canonOf = (o: Object3D | null): string | null => {
      let p = o;
      while (p !== null) {
        if (this.skirts.has(p)) {
          // garment on skirt bones: neither hips nor legs (see prepare.ts)
          return p.name === SKIRT_UPPER ? 'skirt_upper' : 'skirt_lower';
        }
        const c = this.objToCanon.get(p);
        if (c !== undefined) {
          return c;
        }
        p = p.parent;
      }
      return null;
    };
    const dists = new Map<string, number[]>();
    const hipsY = restPos.get('hips')?.y ?? 0;
    // Gear hanging from the waist (a hammer on a tool belt, a holster, a
    // tunic's hem): skin that moves with the pelvis or spine but hangs well
    // below the hip joints, where the body itself is skinned to the thighs.
    // It is neither seat nor body for contact: a hammer taken as the lowest
    // point of the seat held a seated worker up off the beam he sat on.
    const thighJointY = Math.min(restPos.get('l_thigh')?.y ?? hipsY, restPos.get('r_thigh')?.y ?? hipsY);
    const thighJointX = Math.max(Math.abs((restPos.get('l_thigh')?.x ?? 0) - (restPos.get('hips')?.x ?? 0)), Math.abs((restPos.get('r_thigh')?.x ?? 0) - (restPos.get('hips')?.x ?? 0)));
    // Also gear on a belt beside the hips (a holster, a hammer's head): such
    // skin below the hip joints and far out to the side of them
    const hangingGear = (canon: string, p: Vector3): boolean => {
      if (!TORSO_BONES.has(canon)) {
        return false;
      }
      const sc = this.data.height / 1.75;
      const below = p.y < thighJointY - HANGING_GEAR_BELOW * sc;
      const beside = p.y < thighJointY - 0.02 * sc && Math.abs(p.x - (restPos.get('hips')?.x ?? 0)) > thighJointX + BELT_GEAR_SIDE * sc;
      return below || beside;
    };
    // upper 40% of the thigh (rest pose, legs straight down)
    const seatThighLimit = (side: string | null): number => {
      const hip = side === null ? undefined : restPos.get(`${side}_thigh`);
      const knee = side === null ? undefined : restPos.get(`${side}_shin`);
      if (hip === undefined || knee === undefined) {
        return -Infinity;
      }
      return hip.y - 0.4 * (hip.y - knee.y);
    };
    const add =(set: ContactSet, mesh: SkinnedMesh, index: number): void => {
      let list = this.contact.get(set);
      if (list === undefined) {
        list = [];
        this.contact.set(set, list);
      }
      list.push({ mesh, index });
    };
    const meshes: SkinnedMesh[] = [];
    model.traverse((o) => {
      if ((o as SkinnedMesh).isSkinnedMesh === true) {
        meshes.push(o as SkinnedMesh);
      }
    });
    const segEnd = new Map<string, string>();
    for (const [bone, ends] of CAPSULE_SEGMENTS) {
      const to = ends.find((e) => restPos.has(e));
      if (restPos.has(bone) && to !== undefined) {
        segEnd.set(bone, to);
        dists.set(bone, []);
      }
    }
    // feet without toes: the sole is measured from the skin (see RigData.soles)
    const soleSamples = new Map<'l' | 'r', { foot: Vector3[]; heel: Vector3[] }>();
    for (const sd of ['l', 'r'] as const) {
      if (restPos.has(`${sd}_foot`) && !restPos.has(`${sd}_toes`)) {
        soleSamples.set(sd, { foot: [], heel: [] });
      }
    }
    const footHalfWidth = 0.06 * (this.data.height / 1.75);
    const v = new Vector3();

    // skin samples for the solver (RigData.skin), one per cell of each region
    const skin = this.data.skin;
    const boneIndex = new Map<string, number>();
    const cells = new Map<ContactSet, Set<string>>();
    const scale = this.data.height / 1.75;
    const indexOf = (name: string): number => {
      let bi = boneIndex.get(name);
      if (bi === undefined) {
        bi = skin.bones.length;
        skin.bones.push(name);
        boneIndex.set(name, bi);
      }
      return bi;
    };
    // half-joint helper bones (makehuman.ts): their own rest frame and pivot
    const helperIndex = new Map<Object3D, number | null>();
    const helperOf = (bone: Object3D): number | null => {
      const known = helperIndex.get(bone);
      if (known !== undefined) {
        return known;
      }
      let result: number | null = null;
      const halfOf = bone.userData['halfOf'];
      const child = typeof halfOf === 'string' ? model.getObjectByName(halfOf) : undefined;
      const parentCanon = canonOf(bone.parent);
      const childCanon = child === undefined ? null : canonOf(child);
      const childData = childCanon === null ? undefined : this.data.bones.get(childCanon);
      if (child !== undefined && parentCanon !== null && this.data.bones.has(parentCanon) && childCanon !== null && childData !== undefined) {
        const rest = bone.getWorldQuaternion(new Quaternion());
        result = skin.helpers.length;
        skin.helpers.push({
          parent: indexOf(parentCanon),
          child: indexOf(childCanon),
          g: rest.multiply(childData.restQuat.clone().invert()),
          pivot: bone.getWorldPosition(new Vector3()),
        });
      }
      helperIndex.set(bone, result);
      return result;
    };
    const addSample = (set: ContactSet, mesh: SkinnedMesh, si: BufferAttribute, sw: BufferAttribute, i: number, p: Vector3): void => {
      const cell = SKIN_CELL[set] * scale;
      const key = `${Math.floor(p.x / cell)},${Math.floor(p.y / cell)},${Math.floor(p.z / cell)}`;
      let taken = cells.get(set);
      if (taken === undefined) {
        taken = new Set();
        cells.set(set, taken);
      }
      if (taken.has(key)) {
        return;
      }
      // what moves the vertex: canonical bones (by index into skin.bones) and
      // half-joint helper bones (by -(index into skin.helpers) - 1). A vertex
      // moved largely by the skirt bones is garment cloth (see prepare.ts),
      // not a body contact, and is left out: those bones turn about the hips
      // by the legs' average, which the leg bones do not reproduce once the
      // legs bend
      const weights = new Map<number, number>();
      const pivots = new Map<number, Vector3>();
      let garmentWeight = 0;
      for (let k = 0; k < 4; k++) {
        const w = sw.getComponent(i, k);
        const bone = mesh.skeleton.bones[si.getComponent(i, k)];
        if (w <= 0 || bone === undefined) {
          continue;
        }
        const h = helperOf(bone);
        if (h !== null) {
          weights.set(-h - 1, (weights.get(-h - 1) ?? 0) + w);
          pivots.set(-h - 1, skin.helpers[h]?.pivot ?? new Vector3());
          continue;
        }
        const c = canonOf(bone);
        if (c === 'skirt_upper' || c === 'skirt_lower') {
          garmentWeight += w;
        } else if (c !== null && this.data.bones.has(c)) {
          const bi = indexOf(c);
          weights.set(bi, (weights.get(bi) ?? 0) + w);
          pivots.set(bi, this.data.bones.get(c)?.restPos ?? new Vector3());
        }
      }
      const total = [...weights.values()].reduce((a, b) => a + b, 0);
      if (total <= 1e-6 || garmentWeight > 0.25 * (total + garmentWeight)) {
        return;
      }
      taken.add(key);
      const sample = { bones: [] as number[], weights: [] as number[], local: [] as Vector3[] };
      for (const [index, w] of weights) {
        sample.bones.push(index);
        sample.weights.push(w / total);
        sample.local.push(p.clone().sub(pivots.get(index) ?? new Vector3()));
      }
      let list = skin.regions.get(set);
      if (list === undefined) {
        list = [];
        skin.regions.set(set, list);
      }
      list.push(skin.samples.length);
      skin.samples.push(sample);
    };

    for (const mesh of meshes) {
      const boneCanon = mesh.skeleton.bones.map((b) => canonOf(b));
      const pos = mesh.geometry.getAttribute('position') as BufferAttribute;
      const si = mesh.geometry.getAttribute('skinIndex') as BufferAttribute | undefined;
      const sw = mesh.geometry.getAttribute('skinWeight') as BufferAttribute | undefined;
      if (si === undefined || sw === undefined) {
        continue;
      }
      for (let i = 0; i < pos.count; i++) {
        let best = -1;
        let bestW = 0;
        for (let k = 0; k < 4; k++) {
          const w = sw.getComponent(i, k);
          if (w > bestW) {
            bestW = w;
            best = si.getComponent(i, k);
          }
        }
        const canon = best < 0 ? null : (boneCanon[best] ?? null);
        if (canon === null) {
          continue;
        }
        mesh.getVertexPosition(i, v);
        v.applyMatrix4(mesh.matrixWorld); // rest pose, character space (root is identity here)
        const side = canon.startsWith('l_') ? 'l' : canon.startsWith('r_') ? 'r' : null;
        const part = side === null ? canon : canon.slice(2);
        const samples = side === null ? undefined : soleSamples.get(side);
        const footData = side === null ? undefined : this.data.bones.get(`${side}_foot`);
        if (samples !== undefined && footData !== undefined && (part === 'foot' || part === 'shin')) {
          const off = v.clone().sub(footData.restPos).applyQuaternion(footData.C);
          if (part === 'foot' && bestW > 0.5) {
            samples.foot.push(off);
          }
          // the heel may be skinned to the shin: anything below the ankle
          // and within a foot's width of it
          if (off.y < 0 && Math.abs(off.x) < footHalfWidth) {
            samples.heel.push(off);
          }
        }
        // hands and feet are measured separately: they are placed by IK
        const garment = canon === 'skirt_upper' || canon === 'skirt_lower';
        if (side !== null && (part === 'foot' || part === 'toes')) {
          add(`${side}_foot`, mesh, i);
          addSample(`${side}_foot`, mesh, si, sw, i, v);
        } else if (side !== null && (part === 'hand' || /^(thumb|index|middle|ring|pinky)\d$/.test(part))) {
          add(`${side}_hand`, mesh, i);
          addSample(`${side}_hand`, mesh, si, sw, i, v);
        } else {
          if (i % 5 === 0) {
            add('body', mesh, i);
          }
          // the solver's body samples leave out loose garment cloth and gear
          // hanging from the waist
          if (!garment && !hangingGear(canon, v)) {
            addSample('body', mesh, si, sw, i, v);
          }
        }
        // the seat: buttocks and the back of the upper thigh. Not the whole
        // thigh: with sloping thighs the knee end would hang below the seat.
        // Pelvis skin out past the thighs' outer edge (belt pouches) or
        // hanging below the hips (gear) is not sat on
        const besideThighs = Math.abs(v.x - (restPos.get('hips')?.x ?? 0)) > thighJointX + SEAT_SIDE_MARGIN * (this.data.height / 1.75);
        const pelvisSeat = canon === 'hips' && !hangingGear(canon, v) && !besideThighs;
        if (v.y < hipsY && (pelvisSeat || (part === 'thigh' && v.y > seatThighLimit(side)))) {
          add('seat', mesh, i);
          addSample('seat', mesh, si, sw, i, v);
        }
        // a robe sat on: its upper part, as for the thighs
        if (canon === 'skirt_upper' && v.y < hipsY && v.y > Math.min(seatThighLimit('l'), seatThighLimit('r'))) {
          add('seat', mesh, i);
          addSample('seat', mesh, si, sw, i, v);
        }
        const to = segEnd.get(canon);
        const a = restPos.get(canon);
        const b = to === undefined ? undefined : restPos.get(to);
        if (a !== undefined && b !== undefined && bestW > 0.6) {
          if (DEPTH_CAPSULES.has(canon)) {
            // front-to-back depth, not width: arms cross in front of the
            // chest, and a round capsule as wide as the shoulders would push
            // them far off the body
            const t = Math.max(0, Math.min(1, (v.y - a.y) / Math.max(1e-6, b.y - a.y)));
            dists.get(canon)?.push(Math.abs(v.z - (a.z + t * (b.z - a.z))));
          } else {
            dists.get(canon)?.push(segmentDistance(v, a, b));
          }
        }
      }
    }
    for (const [sd, s] of soleSamples) {
      if (s.foot.length < 8 || s.heel.length < 4) {
        continue;
      }
      // toe tip: the front of the foot, at the bottom of its last 2 cm
      const front = s.foot.reduce((a, b) => (b.z > a.z ? b : a));
      const nearFront = s.foot.filter((p) => p.z > front.z - 0.02);
      const tipY = Math.min(...nearFront.map((p) => p.y));
      // heel: the back of the sole, at the bottom of its last 2 cm
      const back = s.heel.reduce((a, b) => (b.z < a.z ? b : a));
      const nearBack = s.heel.filter((p) => p.z < back.z + 0.02);
      const heelY = Math.min(...nearBack.map((p) => p.y));
      // ball: 70% of the way from heel to toe tip, at the bottom of the sole there
      const ballZ = back.z + BALL_ALONG * (front.z - back.z);
      const nearBall = s.foot.filter((p) => Math.abs(p.z - ballZ) < 0.02);
      const ballY = nearBall.length > 0 ? Math.min(...nearBall.map((p) => p.y)) : Math.min(heelY, tipY);
      const ballX = back.x + BALL_ALONG * (front.x - back.x);
      this.data.soles.set(sd, {
        heel: new Vector3(back.x, heelY, back.z),
        ball: new Vector3(ballX, ballY, ballZ),
        tip: new Vector3(front.x, tipY, front.z),
      });
    }
    for (const [bone, list] of dists) {
      const to = segEnd.get(bone);
      if (to === undefined || list.length < 8) {
        continue;
      }
      list.sort((a, b) => a - b);
      // a little under the median: capsules should touch, not overlap, at
      // rest. Depth samples run from the flanks (0) to the front/back surface,
      // so the surface is near the top of the distribution.
      const torso = bone === 'hips' || bone === 'spine' || bone === 'spine_mid' || bone === 'chest';
      const q = DEPTH_CAPSULES.has(bone) ? 0.8 : torso ? 0.45 : 0.5;
      const radius = list[Math.floor(list.length * q)] ?? 0;
      // the chest capsule stops short of the neck, which is far thinner
      this.data.capsules.set(bone, bone === 'chest' ? { to, radius, length: 0.6 } : { to, radius });
    }
  }

  /**
   * Lowest point (character-space y) of the deformed skin in the given
   * regions. Must be called after apply(); uses the current bone matrices.
   */
  lowestPoint(sets: ContactSet[]): number {
    this.root.updateMatrixWorld(true);
    const v = new Vector3();
    let min = Infinity;
    for (const set of sets) {
      for (const { mesh, index } of this.contact.get(set) ?? []) {
        mesh.getVertexPosition(index, v);
        v.applyMatrix4(mesh.matrixWorld);
        this.root.worldToLocal(v);
        min = Math.min(min, v.y);
      }
    }
    return min;
  }

  /**
   * Character-space rotation of a skirt bone: its rest rotation turned by the
   * average of its two drivers' turns away from their rest rotations.
   */
  private skirtRotation(o: Object3D, out: SolveOutput): Quaternion | undefined {
    const s = this.skirts.get(o);
    if (s === undefined) {
      return undefined;
    }
    const qa = out.quats.get(s.a);
    const qb = out.quats.get(s.b);
    const ra = this.data.bones.get(s.a)?.restQuat;
    const rb = this.data.bones.get(s.b)?.restQuat;
    if (qa === undefined || qb === undefined || ra === undefined || rb === undefined) {
      return undefined;
    }
    const da = qa.clone().multiply(ra.clone().invert());
    const db = qb.clone().multiply(rb.clone().invert());
    return da.slerp(db, 0.5).multiply(s.restQ);
  }

  /** Apply solver output. Assumes root's world transform is the figure placement. */
  apply(out: SolveOutput): void {
    const hipsObj = this.boneObjs.get('hips');
    if (hipsObj !== undefined) {
      hipsObj.position.copy(this.hipsRestLocal).add(out.hipsDelta.clone().applyMatrix3(this.hipsParentInv));
    }
    const visit = (o: Object3D, parentQ: Quaternion): void => {
      const canon = this.objToCanon.get(o);
      let q: Quaternion;
      const desired = canon === undefined ? this.skirtRotation(o, out) : out.quats.get(canon);
      if (desired !== undefined) {
        o.quaternion.copy(parentQ.clone().invert().multiply(desired));
        q = desired;
      } else {
        q = parentQ.clone().multiply(o.quaternion);
      }
      for (const c of o.children) {
        visit(c, q);
      }
    };
    visit(this.inner, new Quaternion());
    const half = new Quaternion();
    for (const h of this.helpers) {
      half.copy(h.childRestInv).multiply(h.child.quaternion);
      h.helper.quaternion.copy(h.helperRest).multiply(new Quaternion().slerp(half, 0.5));
    }
  }
}
