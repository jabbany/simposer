// Anatomical ranges of motion, read from local rotations in the solver's
// zero frames (docs/natural-pose-design.md). Each joint reads as angles in
// the directions the DSL names them, and `excess` lists by how much (radians)
// each range is passed, negative while inside it.
//
// Readings: the wrist turns first (forearm pronation, about the bone's Y),
// then bends in the turned frame (flexion toward the palm, deviation toward
// the thumb), as setLocalRotations builds it; shoulder and hip read a twist
// after the shortest swing from hanging (Tolani's swing and twist); neck and
// trunk read yaw, pitch and roll (YXZ), as the DSL composes them.
import { Euler, Quaternion, Vector3 } from 'three';
import type { PoseState } from './poseState.ts';

const DEG = Math.PI / 180;
const DOWN = new Vector3(0, -1, 0);

/** Normal active ranges (degrees), after physiotherapy tables. */
export const ROM_DEG = {
  shoulderTwistOut: 95,
  shoulderTwistIn: 95,
  wristFlex: 80,
  // active extension is about 70; a hand carrying weight (leaning back on
  // it, a push-up) extends to about 90
  wristExtend: 80,
  wristRadial: 25,
  wristUlnar: 40,
  supinate: 90,
  pronate: 90,
  neckTurn: 80,
  neckFlex: 70,
  neckExtend: 60,
  neckTilt: 45,
  trunkTwist: 45,
  trunkFlex: 90,
  trunkExtend: 35,
  trunkLean: 40,
  hipFlex: 135,
  hipExtend: 30,
  hipAbduct: 60,
  hipAdduct: 30,
  hipTwistOut: 60,
  hipTwistIn: 45,
};

const R = Object.fromEntries(Object.entries(ROM_DEG).map(([k, v]) => [k, v * DEG])) as Record<keyof typeof ROM_DEG, number>;

function wrap(a: number): number {
  if (a > Math.PI) {
    return a - 2 * Math.PI;
  }
  if (a < -Math.PI) {
    return a + 2 * Math.PI;
  }
  return a;
}

/** Twist about +Y after the shortest swing that takes -Y where q takes it. */
export function twistAfterSwing(q: Quaternion): number {
  const d = DOWN.clone().applyQuaternion(q);
  const swing = new Quaternion().setFromUnitVectors(DOWN, d);
  const t = swing.invert().multiply(q);
  return wrap(2 * Math.atan2(t.y, t.w));
}

export interface WristReading {
  /** toward the palm (negative: toward the back of the hand) */
  flex: number;
  /** toward the thumb (negative: toward the little finger) */
  dev: number;
  /** forearm turn from palm-in: palm forward/up (negative: back/down) */
  sup: number;
}

export function readWrist(q: Quaternion, sg: number): WristReading {
  const twist = new Quaternion(0, q.y, 0, q.w).normalize();
  const f = DOWN.clone().applyQuaternion(twist.clone().invert().multiply(q));
  return {
    flex: Math.atan2(-sg * f.x, -f.y),
    dev: Math.asin(Math.max(-1, Math.min(1, f.z))),
    sup: sg * wrap(2 * Math.atan2(twist.y, twist.w)),
  };
}

/**
 * Wrist excesses: the ellipse of flexion and deviation (scaled to radians by
 * the range in that direction) and the forearm turn either way.
 */
export function wristExcess(q: Quaternion, sg: number): number[] {
  const w = readWrist(q, sg);
  const fr = w.flex >= 0 ? R.wristFlex : R.wristExtend;
  const dr = w.dev >= 0 ? R.wristRadial : R.wristUlnar;
  // the bend's size past the ellipse's radius in its direction: with e the
  // ellipse norm of the bend a, that radius is a / e
  const a = Math.hypot(w.flex, w.dev);
  const e = Math.sqrt((w.flex / fr) ** 2 + (w.dev / dr) ** 2);
  const bendExcess = e < 1e-9 ? -fr : a - a / e;
  return [bendExcess, w.sup - R.supinate, -w.sup - R.pronate];
}

/** A comfort cost of the wrist: each reading as a share of its range, squared. */
export function wristCost(q: Quaternion, sg: number): number {
  const w = readWrist(q, sg);
  return (w.flex / (w.flex >= 0 ? R.wristFlex : R.wristExtend)) ** 2
    + (w.dev / (w.dev >= 0 ? R.wristRadial : R.wristUlnar)) ** 2
    + (w.sup / (w.sup >= 0 ? R.supinate : R.pronate)) ** 2;
}

/**
 * Shoulder twist excesses, outward and inward, for the upper arm's rotation
 * relative to the chest. The reading turns quickly toward overhead (and real
 * limits loosen there), so the range widens above 100 degrees of elevation.
 */
export function shoulderExcess(qRel: Quaternion, sg: number): number[] {
  const d = DOWN.clone().applyQuaternion(qRel);
  const elevation = Math.acos(Math.max(-1, Math.min(1, -d.y)));
  const widen = Math.max(0, elevation - 100 * DEG) * 1.5;
  const tw = sg * twistAfterSwing(qRel);
  return [tw - R.shoulderTwistOut - widen, -tw - R.shoulderTwistIn - widen];
}

export function shoulderCost(qRel: Quaternion, sg: number): number {
  const d = DOWN.clone().applyQuaternion(qRel);
  const elevation = Math.acos(Math.max(-1, Math.min(1, -d.y)));
  const tw = sg * twistAfterSwing(qRel);
  // elevation costs against a horizontal arm (90): holding the arm up works
  // against gravity, and ergonomic scores (RULA) weigh it at least as much
  // as the wrist. Against a full raise (180) it was so cheap that an elbow
  // was lifted out sideways to spare the wrist a palm-down turn.
  // The humeral twist is not scored: its neutral moves with elevation (an
  // arm raised to the side turns outward with it, Codman's paradox), and
  // scored against a fixed neutral it ruled out natural elbow-down arms. The
  // range rows still stop a twist past its limit
  void tw;
  return (elevation / (Math.PI / 2)) ** 2;
}

/** Head on chest (neck and head together): turn, nod and tilt excesses. */
export function neckExcess(qRel: Quaternion): number[] {
  const e = new Euler().setFromQuaternion(qRel, 'YXZ');
  return [Math.abs(e.y) - R.neckTurn, e.x - R.neckFlex, -e.x - R.neckExtend, Math.abs(e.z) - R.neckTilt];
}

export interface TrunkReading {
  /** about the spine's own axis, after the swing */
  twist: number;
  /** forward (negative: back) */
  flex: number;
  /** toward +X, the figure's left (negative: right) */
  lean: number;
}

/**
 * Chest on pelvis, read from where the chest's up axis points: the lean is
 * its tilt to the side, the bend its tilt forward or back in the plane it
 * leans in, the twist the turn left after that swing. Read as YXZ Euler
 * angles, a trunk bent and leaning together lowered its lean reading when
 * the chest bent back against the rest of the spine, and the range limit
 * kinked the spine that way.
 */
export function readTrunk(qRel: Quaternion): TrunkReading {
  const up = new Vector3(0, 1, 0).applyQuaternion(qRel);
  return {
    twist: twistAfterSwing(qRel),
    flex: Math.atan2(up.z, Math.hypot(up.x, up.y) * Math.sign(up.y || 1)),
    lean: Math.asin(Math.max(-1, Math.min(1, up.x))),
  };
}

/** Chest on pelvis: twist, bend and side lean excesses. */
export function trunkExcess(qRel: Quaternion): number[] {
  const t = readTrunk(qRel);
  return [Math.abs(t.twist) - R.trunkTwist, t.flex - R.trunkFlex, -t.flex - R.trunkExtend, Math.abs(t.lean) - R.trunkLean];
}

/** Thigh on pelvis: flexion, extension, abduction, adduction and twist excesses. */
export function hipExcess(q: Quaternion, sg: number): number[] {
  const d = DOWN.clone().applyQuaternion(q);
  const flex = Math.atan2(d.z, -d.y);
  const abd = Math.asin(Math.max(-1, Math.min(1, sg * d.x)));
  const tw = sg * twistAfterSwing(q);
  // as at the shoulder, the twist read after the shortest swing drifts from
  // the anatomical one as the thigh rises (a cross-legged seat read past the
  // range and the limit held the seat 8 mm up): the range widens above 60
  // degrees of elevation
  const elevation = Math.acos(Math.max(-1, Math.min(1, -d.y)));
  const widen = Math.max(0, elevation - 60 * DEG);
  return [flex - R.hipFlex, -flex - R.hipExtend, abd - R.hipAbduct, -abd - R.hipAdduct, tw - R.hipTwistOut - widen, -tw - R.hipTwistIn - widen];
}

// ------------------------------------------------------------ passive tension
//
// Shares of each joint's range in use, one per direction (1 at the end of
// the range, 0 or less toward the other end), for the passive tension of the
// muscles and tendons the joint stretches (fullBody.ts). The same readings
// as the excess functions above.

export function wristShares(q: Quaternion, sg: number): number[] {
  const w = readWrist(q, sg);
  const e = Math.sqrt((w.flex / (w.flex >= 0 ? R.wristFlex : R.wristExtend)) ** 2 + (w.dev / (w.dev >= 0 ? R.wristRadial : R.wristUlnar)) ** 2);
  return [e, w.sup / R.supinate, -w.sup / R.pronate];
}

export function shoulderShares(qRel: Quaternion, sg: number): number[] {
  const d = DOWN.clone().applyQuaternion(qRel);
  const elevation = Math.acos(Math.max(-1, Math.min(1, -d.y)));
  const widen = Math.max(0, elevation - 100 * DEG) * 1.5;
  const tw = sg * twistAfterSwing(qRel);
  return [elevation / Math.PI, tw / (R.shoulderTwistOut + widen), -tw / (R.shoulderTwistIn + widen)];
}

export function neckShares(qRel: Quaternion): number[] {
  const e = new Euler().setFromQuaternion(qRel, 'YXZ');
  return [Math.abs(e.y) / R.neckTurn, e.x / R.neckFlex, -e.x / R.neckExtend, Math.abs(e.z) / R.neckTilt];
}

export function trunkShares(qRel: Quaternion): number[] {
  const t = readTrunk(qRel);
  return [Math.abs(t.twist) / R.trunkTwist, t.flex / R.trunkFlex, -t.flex / R.trunkExtend, Math.abs(t.lean) / R.trunkLean];
}

export function hipShares(q: Quaternion, sg: number): number[] {
  const d = DOWN.clone().applyQuaternion(q);
  const flex = Math.atan2(d.z, -d.y);
  const abd = Math.asin(Math.max(-1, Math.min(1, sg * d.x)));
  const tw = sg * twistAfterSwing(q);
  const elevation = Math.acos(Math.max(-1, Math.min(1, -d.y)));
  const widen = Math.max(0, elevation - 60 * DEG);
  return [flex / R.hipFlex, -flex / R.hipExtend, abd / R.hipAbduct, -abd / R.hipAdduct, tw / (R.hipTwistOut + widen), -tw / (R.hipTwistIn + widen)];
}

/**
 * Neutral bend (degrees) of the hinges, where their muscles are slack: about
 * the bend of a body floating relaxed (NASA's neutral body posture: elbow
 * near 90, knee near 50). Straightening or folding from there stretches one
 * side.
 */
export const HINGE_NEUTRAL_DEG = { elbow: 90, knee: 50 };

/** Shares of a hinge's range in use: [toward straight, toward folded]. */
export function hingeShares(bend: number, neutral: number, max: number): number[] {
  return [(neutral - bend) / neutral, (bend - neutral) / (max - neutral)];
}

/** Passive tension at a share u of the range: flat through the middle, steep toward the end (1 at the end). */
export function tension(u: number, k: number): number {
  return u <= 0 ? 0 : Math.sinh(k * u) / Math.sinh(k);
}

/** Rest points on a kneecap tried by the solver (degrees from its top toward its front), and the default. */
export const KNEE_REST_ANGLES = [0, 30, 60, 90];
export const KNEE_REST_DEFAULT = 45;

const LIMB_PARTS: Record<string, { bone: 'thigh' | 'shin'; along: number }> = {
  // a resting hand lies on the front half of the thigh, toward the knee
  thigh: { bone: 'thigh', along: 0.6 },
  // a hand "on the knee" rests on top of the knee, at the thigh's end
  knee: { bone: 'thigh', along: 0.88 },
  shin: { bone: 'shin', along: 0.4 },
};

/**
 * Where a palm rests on the figure's own thigh, knee or shin: on the side of
 * the limb that faces up, at the limb's surface (its capsule radius), when
 * the limb lies closer to level than to upright. Null for other parts, and
 * for an upright limb (the landmark's own front is right then).
 */
export function limbTop(st: PoseState, part: string, kneeAngle: number = KNEE_REST_DEFAULT): { pos: Vector3; normal: Vector3; bone: string; along: Vector3 } | null {
  const m = /^(left|right)_(thigh|knee|shin)$/.exec(part);
  if (m === null) {
    return null;
  }
  const k = m[1] === 'left' ? 'l' : 'r';
  const def = LIMB_PARTS[m[2] ?? ''];
  if (def === undefined) {
    return null;
  }
  const bone = `${k}_${def.bone}`;
  const child = def.bone === 'thigh' ? `${k}_shin` : `${k}_foot`;
  if (!st.has(bone) || !st.has(child)) {
    return null;
  }
  const a = st.posOf(bone);
  const b = st.posOf(child);
  const axis = b.clone().sub(a).normalize();
  if (Math.abs(axis.y) > 0.7) {
    return null;
  }
  const up = new Vector3(0, 1, 0);
  const normal = up.sub(axis.clone().multiplyScalar(axis.y)).normalize();
  if (m[2] === 'knee') {
    // a hand on the knee rests on the kneecap between its top (0 degrees)
    // and its front (90, along the thigh): the solver picks the angle that
    // suits the arm (KNEE_REST_ANGLES). Low knees take the top (reaching the
    // front hunched the figure), high knees the front (on the top a seated
    // figure folded its arm under its chin)
    const a = kneeAngle * DEG;
    normal.multiplyScalar(Math.cos(a)).addScaledVector(axis, Math.sin(a)).normalize();
  }
  const radius = st.rig.capsules.get(bone)?.radius ?? 0.06 * (st.rig.height / 1.75);
  // the thigh narrows toward the knee
  const r = def.bone === 'thigh' ? radius * (1 - 0.35 * def.along) : radius;
  return { pos: a.clone().lerp(b, def.along).addScaledVector(normal, r), normal, bone, along: axis };
}
