// Rest-pose data the solver needs, independent of three.js scene objects.

import { Quaternion, Vector3 } from 'three';

/** Regions of the skin used to measure contact with a supporting surface. */
export type ContactSet = 'l_foot' | 'r_foot' | 'l_hand' | 'r_hand' | 'seat' | 'body';

export interface RigBoneData {
  name: string;
  parent: string | null;
  /** rest position in character space */
  restPos: Vector3;
  /** rest rotation in character space */
  restQuat: Quaternion;
  /** rotation taking the rest orientation to the anatomical zero orientation */
  C: Quaternion;
  /** offset from the canonical parent in the zero pose */
  zeroOffset: Vector3;
}

export interface RigEndData {
  bone: string;
  /** offset from `bone` in the zero pose */
  zeroOffset: Vector3;
}

export interface RigData {
  bones: Map<string, RigBoneData>;
  /** canonical bones ordered parents first */
  order: string[];
  ends: Map<string, RigEndData>;
  /** standing height in meters */
  height: number;
  /** distance from the head joint to the crown */
  headSize: number;
  /** ankle joint height above the sole in the rest pose */
  ankleHeight: { l: number; r: number };
  /**
   * Body volume as capsules along bone segments, measured from the mesh:
   * radius around the segment from `bone` to `to` (a canonical bone or end),
   * running `length` (fraction, default 1) of the way there.
   */
  capsules: Map<string, { to: string; radius: number; length?: number }>;
  /**
   * Sole points of a foot without a toes bone, measured from the mesh: the
   * back of the heel, the ball and the toe tip, each at the bottom of the
   * sole, as offsets from the ankle in the zero pose. Such rigs (Quaternius)
   * mark the end of the foot bone short of the toe tip, and skin part of the
   * heel to the shin.
   */
  soles: Map<'l' | 'r', { heel: Vector3; ball: Vector3; tip: Vector3 }>;
  /** skin samples the solver places contacts with (see SkinData) */
  skin: SkinData;
}

/**
 * A sample of the skin, skinned by the solver itself: its position is the
 * weighted sum over its influences of pivot + D * local, where `local` is
 * the vertex's offset from the influence's rest pivot (character space).
 * For a canonical bone b the pivot is its joint and D(b) = R(b) * C(b), the
 * turn from its rest pose to its posed one. For a half-joint helper bone,
 * which turns by half its joint, see SkinHelper.
 */
export interface SkinSample {
  /** an index into SkinData.bones, or for a helper -(index into SkinData.helpers) - 1 */
  bones: number[];
  weights: number[];
  local: Vector3[];
}

/**
 * A half-joint helper bone: it hangs from `parent` and turns by half of the
 * child's turn relative to the parent, in its own frame. With
 * M = D(parent)^-1 * D(child), its turn is D(parent) * G * slerp(I, M, 0.5) * G^-1,
 * where G = (helper rest rotation) * (child rest rotation)^-1, and its pivot
 * moves with the parent: P(parent) + D(parent) * (pivot - parent rest position).
 */
export interface SkinHelper {
  parent: number;
  child: number;
  g: Quaternion;
  pivot: Vector3;
}

/**
 * Skin samples by contact region, downsampled from the mesh: the feet and
 * hands (with fingers and toes), the seat (buttocks and the back of the
 * upper thighs), and the rest of the body. Loose garment cloth (a robe's
 * hem) is left out of the body: it would otherwise hold a kneeling figure
 * off the floor.
 */
export interface SkinData {
  bones: string[];
  helpers: SkinHelper[];
  samples: SkinSample[];
  regions: Map<ContactSet, number[]>;
}
