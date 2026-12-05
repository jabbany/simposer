// Pose solver: DOF angles + IK reaches + contacts + self-collision + look-at
// -> per-bone character-space rotations for any rig described by RigData.
//
// Notation: L(b) is a bone's local rotation in zero-frame terms, R(b) is the
// accumulated rotation from the zero pose (R(b) = R(parent) * L(b)), and the
// final bone rotation is Q(b) = R(b) * C(b) * restQuat(b).
//
// Stages, in order:
//   1. local rotations from DOFs (forearm twist shared by forearm and wrist)
//   2. foot reaches (IK, a starting point)
//   3. grounding: a standing body on its feet, a resting body on the parts
//      it rests on (seat, knees, hands, back, front)
//      + legs reaching down to the floor when sitting on a seat
//   4. legs the animation overlaps are turned apart, then each foot is
//      planned (plant weight, planted orientation and ankle, or a resting
//      foot's contact)
//   5. look-at (a starting pose), then hand reaches: the closer hand
//      (chooseHands), each arm placed where it is most comfortable (a
//      starting point)
//   6. the full-body refinement (fullBody.ts): planted feet and resting
//      parts, soles, hand reaches, gaze, anatomical ranges, balance,
//      self-collision, the skin out of props, the ground and a held body;
//      a sitting body also with its pelvis's roll held, keeping the better
//      solve; then again with passive tension (not for gaits)
//   A hand holding another figure's limb is solved from above and from
//   below, keeping the better (solvePose).

import { Matrix4, Quaternion, Vector3 } from 'three';
import type { Effector } from '../dsl/vocab.ts';
import type { ContactSet, RigData } from './rigData.ts';
import { LANDMARKS, LANDMARK_BY_NAME } from './landmarks.ts';
import { FINGERS, fingerKey, footRollAngles, handShapeChannels, handShapeOf, neutralValue, SUPPORT_PARTS } from './lang/channels.ts';
import type { SupportPart } from './lang/channels.ts';
import { PoseState } from './poseState.ts';
import type { Landmark, Side } from './poseState.ts';
import { capsuleOf, closestSegments, collisionPairs, COLLISION_MARGIN, isLegLegPair, limbOf, restOverlaps } from './collision.ts';
import { KNEE_REST_ANGLES, limbTop, shoulderCost, shoulderExcess, wristCost, wristExcess } from './anatomy.ts';
import { boxDistance, MAX_ELBOW, MAX_KNEE, palmDepth, refineFullBody, refineStats, RESTING_ITERATIONS } from './fullBody.ts';
import type { RefineSpec } from './fullBody.ts';
import type { Box, ContactGoal, FootGoal, HandGoal } from './fullBody.ts';

export type { Box } from './fullBody.ts';
export type { Landmark, Side } from './poseState.ts';

/** feet: soles on the floor; lowest: lowest body point; seat: buttocks on the floor */
export type GroundMode = 'feet' | 'lowest' | 'seat';

const DEG = Math.PI / 180;
const AX = new Vector3(1, 0, 0);
const AY = new Vector3(0, 1, 0);
const AZ = new Vector3(0, 0, 1);
const UP = new Vector3(0, 1, 0);

function rot(axis: Vector3, deg: number): Quaternion {
  return new Quaternion().setFromAxisAngle(axis, deg * DEG);
}

function rotRad(axis: Vector3, rad: number): Quaternion {
  return new Quaternion().setFromAxisAngle(axis, rad);
}

/** yaw (Y) then pitch (X) then roll (Z), intrinsic */
function ypr(yaw: number, pitch: number, roll: number): Quaternion {
  return rot(AY, yaw).multiply(rot(AX, pitch)).multiply(rot(AZ, roll));
}

/** Split q into swing * twist, with the twist about `axis` (unit). */
function swingTwist(q: Quaternion, axis: Vector3): { swing: Quaternion; twist: Quaternion } {
  const p = new Vector3(q.x, q.y, q.z).projectOnVector(axis);
  const twist = new Quaternion(p.x, p.y, p.z, q.w);
  if (twist.lengthSq() < 1e-12) {
    twist.identity();
  } else {
    twist.normalize();
  }
  const swing = q.clone().multiply(twist.clone().invert());
  return { swing, twist };
}

export interface ReachTarget {
  /** character-space point, or null when `selfPart` is used */
  point: Vector3 | null;
  /** a landmark on this same figure */
  selfPart: string | null;
  /** outward surface normal at the target (character space), if known */
  normal: Vector3 | null;
  /**
   * blended pose goals: a weighted mix of landmarks on this figure. Weights
   * below 1 in total pull the hand/foot only part way from where the joint
   * angles put it.
   */
  blend?: { part: string; weight: number }[];
  /**
   * the target is on a thin upright prop (a pole): the hand grips it from
   * whichever side is most comfortable, around `center` (its axis at the
   * target's height) at `radius`
   */
  grip?: { center: Vector3; radius: number };
  /** a palm may tilt this far (degrees) from `normal` (a grip) */
  cone?: number;
  /** where on a kneecap a palm rests (degrees from its top toward its front; anatomy.ts limbTop) */
  restAngle?: number;
  /** the landmark the point is on when it is on another figure (`left_wrist`) */
  figurePart?: string;
  /** that figure's id */
  figure?: string;
}

/** Surfaces under the figure, in character space. */
export interface Support {
  /** what the feet stand on (floor, or the top of a box/step) */
  floorY: number;
  /** seat surface when the figure is over a chair/bench/box and the pose sits */
  seatY: number | null;
  /** the ground plane (world y = 0) in character space; default 0 */
  groundY?: number;
}

export interface SolveInput {
  rig: RigData;
  /** joint channels (`left_knee.bend`) and finger channels (`left_index.curl1`), degrees; unset = neutral */
  dofs: Record<string, number>;
  reaches: Partial<Record<Effector, ReachTarget>>;
  /** character-space point to look at */
  look: Vector3 | null;
  ground: GroundMode;
  lift: number;
  /** pose sits on a seat when one is available */
  sit?: boolean;
  /** the pose is an instant of a gait (walk, run): moving, not balanced in place */
  gait?: boolean;
  /** the figure holds another figure or is held by one: weight can pass between them */
  touching?: boolean;
  /** other figures' bodies near this one, as capsules (character space) */
  others?: { a: Vector3; b: Vector3; r: number; figure: string }[];
  /**
   * what carries the body, from the pose's supports (support weights above
   * 0). Without it the supports follow from `ground`: the feet, the seat, or
   * for 'lowest' the parts that are lowest in the pose
   */
  supports?: Partial<Record<SupportPart, number>>;
  support?: Support;
  /** resolve limb self-intersection (default true) */
  collisions?: boolean;
  /** solid parts of props the arms and hands stay out of (character space) */
  obstacles?: Box[];
  /**
   * tops of props a single foot can stand on (boxes, steps), character space:
   * a foot over one, no higher than a step above the floor, stands on it
   */
  surfaces?: Box[];
}

export interface SolveOutput {
  /** desired character-space rotation per canonical bone */
  quats: Map<string, Quaternion>;
  /** translation of the hips from the rest position, character space */
  hipsDelta: Vector3;
  /** posed landmarks in character space */
  landmarks: Map<string, Landmark>;
  /** posed joint positions in character space */
  joints: Map<string, Vector3>;
  /**
   * which skin regions rest on which height (the feet of a body in the air,
   * the seat, the parts a body rests on), for measuring contact
   */
  contact: { sets: ContactSet[]; targetY: number } | null;
  /**
   * every free foot the solver places on or over a surface, with its plant
   * weight (1 planted, towards 0 lifting off, 0 airborne); standing feet are
   * those of a standing or gait pose, the others rest beside a seated,
   * kneeling or lying body
   */
  restingFeet: { foot: Side; targetY: number; weight: number; standing: boolean }[];
  /** the hand reaches as solved (chooseHands may give a reach to the closer hand) */
  reaches?: SolveInput['reaches'];
  /** what chooseHands changed, if anything */
  handNote?: string | null;
}

function dof(d: Record<string, number>, key: string): number {
  return d[key] ?? 0;
}

/**
 * Shoulder girdle rhythm (an "auto clavicle"): above about 40 degrees of arm
 * elevation the collarbone rises, about a degree for every four of the arm
 * (the shoulder blade's rotation, which the rigs do not have, is folded into
 * it), and it comes forward or back with an arm reaching forward or back.
 * The upper arm is turned back by the same amount, so it points where it
 * did; only the shoulder joint moves. Without it an arm raised overhead
 * pivoted at a fixed shoulder point and the shoulder looked broken.
 */
const CLAVICLE_RISE_FROM = 40;
const CLAVICLE_RISE_RATE = 0.25;
const CLAVICLE_RISE_MAX = 25;
const CLAVICLE_FORWARD_MAX = 12;

export function shoulderRhythm(st: PoseState, k: Side): void {
  const cl = `${k}_clavicle`;
  const ua = `${k}_upperarm`;
  if (!st.has(cl) || !st.has(ua)) {
    return;
  }
  const sg = k === 'l' ? 1 : -1;
  // the arm relative to the chest (the collarbone's parent frame)
  const arm = st.local(cl).clone().multiply(st.local(ua));
  const d = new Vector3(0, -1, 0).applyQuaternion(arm);
  const elevation = Math.acos(Math.max(-1, Math.min(1, -d.y))) / DEG;
  const rise = Math.min(CLAVICLE_RISE_MAX, Math.max(0, elevation - CLAVICLE_RISE_FROM) * CLAVICLE_RISE_RATE);
  // forward or back as the arm points forward or back, more as it rises
  const forward = Math.max(-0.5, Math.min(1, d.z)) * CLAVICLE_FORWARD_MAX * Math.min(1, elevation / 90);
  const clav = rot(AY, -sg * forward).multiply(rot(AZ, sg * rise));
  st.L.set(cl, clav);
  st.L.set(ua, clav.clone().invert().multiply(arm));
}

export function setLocalRotations(st: PoseState, dofs: Record<string, number>): void {
  st.L.set('hips', ypr(dof(dofs, 'hips.turn_left'), dof(dofs, 'hips.bend_forward'), -dof(dofs, 'hips.lean_left')));

  const torso = ['spine', 'spine_mid', 'chest'].filter((b) => st.has(b));
  const n = Math.max(1, torso.length);
  for (const b of torso) {
    st.L.set(b, ypr(dof(dofs, 'torso.twist_left') / n, dof(dofs, 'torso.bend_forward') / n, -dof(dofs, 'torso.lean_left') / n));
  }
  setHeadRotations(st, dof(dofs, 'head.turn_left'), dof(dofs, 'head.nod_down'), dof(dofs, 'head.tilt_left'));

  for (const side of ['left', 'right'] as const) {
    const k: Side = side === 'left' ? 'l' : 'r';
    const sg = side === 'left' ? 1 : -1;
    const g = (j: string, d: string): number => dof(dofs, `${side}_${j}.${d}`);
    st.L.set(`${k}_upperarm`, rot(AX, -g('arm', 'raise_forward')).multiply(rot(AZ, sg * g('arm', 'raise_sideways'))).multiply(rot(AY, sg * g('arm', 'twist_out'))));
    // Pronation/supination is applied at the wrist: rigs without forearm twist
    // bones would otherwise turn the elbow skin as a block. The wrist helper
    // joint (and dual quaternion skinning) spreads it over the lower forearm.
    const sup = sg * g('wrist', 'turn_palm_forward');
    st.L.set(`${k}_forearm`, rot(AX, -Math.min(MAX_ELBOW, g('elbow', 'bend'))));
    st.L.set(`${k}_hand`, rot(AY, sup).multiply(rot(AZ, -sg * g('wrist', 'bend'))).multiply(rot(AX, -g('wrist', 'bend_thumb_side'))));
    st.L.set(`${k}_clavicle`, new Quaternion());
    shoulderRhythm(st, k);
    st.L.set(`${k}_thigh`, rot(AX, -g('leg', 'raise_forward')).multiply(rot(AZ, sg * g('leg', 'raise_sideways'))).multiply(rot(AY, sg * g('leg', 'twist_out'))));
    st.L.set(`${k}_shin`, rot(AX, Math.min(MAX_KNEE, g('knee', 'bend'))));
    // inversion (roll_in) turns the sole toward the body's midline
    st.L.set(`${k}_foot`, rot(AX, g('ankle', 'point')).multiply(rot(AY, sg * g('ankle', 'turn_out'))).multiply(rot(AZ, -sg * g('ankle', 'roll_in'))));
    if (st.has(`${k}_toes`)) {
      st.L.set(`${k}_toes`, rot(AX, -g('toes', 'bend_up')));
    }
    for (const finger of FINGERS) {
      for (const i of [1, 2, 3] as const) {
        const key = fingerKey(side, finger, i);
        const a = dofs[key] ?? neutralValue(key);
        const q = finger === 'thumb'
          ? rot(AY, -sg * a).multiply(rot(AZ, -sg * a * 0.3))
          : rot(AZ, -sg * a);
        st.L.set(`${k}_${finger}${i}`, q);
      }
    }
  }
}

function setHeadRotations(st: PoseState, turn: number, nod: number, tilt: number): void {
  if (st.has('neck')) {
    st.L.set('neck', ypr(turn * 0.4, nod * 0.4, -tilt * 0.4));
    st.L.set('head', ypr(turn * 0.6, nod * 0.6, -tilt * 0.6));
  } else {
    st.L.set('head', ypr(turn, nod, -tilt));
  }
}

function perpUnit(v: Vector3, axis: Vector3): Vector3 | null {
  const p = v.clone().sub(axis.clone().multiplyScalar(v.dot(axis)));
  const len = p.length();
  return len < 1e-5 ? null : p.multiplyScalar(1 / len);
}

/**
 * Two-bone IK. `upper`/`lower`/`end` are canonical bones (shoulder/elbow/wrist
 * or hip/knee/ankle). `bendSign` is -1 for arms (elbow bends the forearm
 * toward +Z of the limb frame) and +1 for legs (knee bends toward -Z).
 * The lower twist (forearm pronation) is kept; the bend is capped at maxBend.
 */
function solveTwoBone(st: PoseState, upper: string, lower: string, end: string, target: Vector3, pole: Vector3, bendSign: 1 | -1, maxBend: number): void {
  const lb = st.rig.bones.get(lower);
  const eb = st.rig.bones.get(end);
  const ub = st.rig.bones.get(upper);
  if (lb === undefined || eb === undefined || ub === undefined) {
    return;
  }
  const l1 = lb.zeroOffset.length();
  const l2 = eb.zeroOffset.length();
  const S = st.posOf(upper);
  const toT = target.clone().sub(S);
  let d = toT.length();
  if (d < 1e-5) {
    return;
  }
  const dir = toT.clone().multiplyScalar(1 / d);
  // the joint cannot fold past maxBend: that sets a minimum reach
  const minD = Math.sqrt(l1 * l1 + l2 * l2 + 2 * l1 * l2 * Math.cos(maxBend * DEG));
  d = Math.min(l1 + l2 - 1e-4, Math.max(minD + 1e-4, d));
  const cosA = (l1 * l1 + d * d - l2 * l2) / (2 * l1 * d);
  const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));
  const bendDir = perpUnit(pole, dir) ?? perpUnit(new Vector3(0, 0, -1), dir) ?? new Vector3(1, 0, 0);
  const E = S.clone().add(dir.clone().multiplyScalar(l1 * cosA)).add(bendDir.clone().multiplyScalar(l1 * sinA));
  const T = S.clone().add(dir.clone().multiplyScalar(d));
  const u = E.clone().sub(S).normalize();
  const w = T.clone().sub(E).normalize();
  let side = perpUnit(w, u);
  if (side === null) {
    const cur = new Vector3(0, 0, 1).applyQuaternion(st.rotOf(upper));
    side = perpUnit(cur, u) ?? new Vector3(0, 0, 1);
    side.multiplyScalar(-bendSign);
  }
  const zAxis = bendSign === -1 ? side : side.clone().negate();
  const yAxis = u.clone().negate();
  const xAxis = new Vector3().crossVectors(yAxis, zAxis).normalize();
  st.setWorld(upper, new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(xAxis, yAxis, zAxis)));
  const theta = Math.acos(Math.max(-1, Math.min(1, u.dot(w)))) / DEG;
  // keep any existing twist of the lower bone about its own axis
  const { twist } = swingTwist(st.local(lower), AY);
  st.L.set(lower, rot(AX, bendSign * Math.min(maxBend, theta)).multiply(twist));
  st.fk();
}

/**
 * Elbow swivels tried when an arm reaches (degrees from the elbow hanging
 * straight down below the shoulder-wrist line, positive outward, past 90 up).
 */
const SWIVEL_STEPS = [-60, -40, -20, 0, 15, 30, 45, 60, 75, 90, 110, 130, 150];
/** How far a hand holding another figure's limb comes from the reacher's side rather than from above or below (1: 45 degrees). */
const LIMB_APPROACH_SIDE = 0.5;

interface SavedPose { locals: Map<string, Quaternion>; delta: Vector3 }

/** Every bone's local rotation and the pelvis offset, to come back to. */
function savePose(st: PoseState): SavedPose {
  const locals = new Map<string, Quaternion>();
  for (const [b, q] of st.L) {
    locals.set(b, q.clone());
  }
  return { locals, delta: st.delta.clone() };
}

function restorePose(st: PoseState, saved: SavedPose): void {
  for (const [b, q] of saved.locals) {
    st.L.set(b, q.clone());
  }
  st.delta.copy(saved.delta);
  st.fk();
}

/** Finger directions tried in the plane of a surface a palm rests on. */
const FINGER_STEPS = 16;
/** Comfort: cost of the elbow's height, per upper-arm length above the shoulder. */
const ELBOW_HEIGHT_COST = 1.5;
/** Comfort: cost of the elbow inside the torso, per 5 cm (times height / 1.75), squared. */
const TORSO_COST = 4;
/**
 * Comfort: weight of the wrist and forearm turn against the shoulder. A
 * person turns the forearm and bends the wrist near their ends before
 * holding an elbow up.
 */
const WRIST_WEIGHT = 0.5;
/** Comfort: cost of fingers pointing opposite the way a hand rests (half at right angles). */
const FINGER_PREFERENCE = 1;
/** Comfort: cost of fingers pointing back the way the hand came (squared share of straight back). */
const FINGERS_BACK_COST = 3;
/** Comfort: cost of a joint past its range, per radian squared. */
const PAST_RANGE_COST = 50;

/**
 * The most comfortable orientation of a palm on a surface (outward normal
 * n): palm into the surface, fingers in the direction, among FINGER_STEPS in
 * the surface's plane, that bends and turns the wrist least for where the
 * forearm is (wristCost, ranges in anatomy.ts).
 */
function bestHandOn(st: PoseState, k: Side, n: Vector3, prefer: Vector3 | null, only: Vector3 | null = null): { q: Quaternion; cost: number; fingers: Vector3 } {
  const hand = `${k}_hand`;
  const sg = k === 'l' ? 1 : -1;
  const Rf = st.rotOf(`${k}_forearm`);
  const t1 = perpUnit(new Vector3(0, 0, 1).applyQuaternion(st.rotOf('hips')), n) ?? perpUnit(new Vector3(1, 0, 0), n) ?? new Vector3(0, 0, 1);
  const t2 = new Vector3().crossVectors(n, t1);
  // hand zero frame: fingers along -Y, palm facing -sg X
  const X = n.clone().multiplyScalar(sg).normalize();
  let best = { q: st.local(hand).clone(), cost: Infinity, fingers: t1.clone() };
  // a direction already chosen (a later pass of the reach) is kept
  const fixed = only === null ? null : perpUnit(only, n);
  for (let i = 0; i < (fixed === null ? FINGER_STEPS : 1); i++) {
    const a = (2 * Math.PI * i) / FINGER_STEPS;
    const f = fixed !== null ? fixed.clone() : t1.clone().multiplyScalar(Math.cos(a)).addScaledVector(t2, Math.sin(a));
    const fingers = f.clone();
    const Y = f.negate();
    const Z = new Vector3().crossVectors(X, Y).normalize();
    const local = Rf.clone().invert().multiply(new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(X, Y, Z)));
    const over = Math.max(0, ...wristExcess(local, sg));
    // fingers point the way the hand rests (along a limb toward its end,
    // away from the body on a prop), not back at the body
    const along = prefer === null ? 1 : Y.dot(prefer) * -1;
    const cost = wristCost(local, sg) + PAST_RANGE_COST * over * over
      + FINGER_PREFERENCE * (1 - along) / 2 + FINGERS_BACK_COST * Math.max(0, -along) ** 2;
    if (cost < best.cost) {
      best = { q: local, cost, fingers };
    }
  }
  return best;
}

/**
 * How uncomfortable an arm's pose is (the RULA idea): the shoulder's
 * elevation and twist and the wrist's bend and turn, each as a share of its
 * range, squared; joints past their range; the elbow's height (an arm
 * hangs); the elbow inside the torso.
 */
function armComfort(st: PoseState, k: Side, chest: string): number {
  const sg = k === 'l' ? 1 : -1;
  const s = st.rig.height / 1.75;
  const S = st.posOf(`${k}_upperarm`);
  const E = st.posOf(`${k}_forearm`);
  const l1 = Math.max(1e-6, E.distanceTo(S));
  const rel = st.rotOf(chest).clone().invert().multiply(st.rotOf(`${k}_upperarm`));
  const handL = st.local(`${k}_hand`);
  const over = Math.max(0, ...wristExcess(handL, sg), ...shoulderExcess(rel, sg));
  let cost = shoulderCost(rel, sg) + WRIST_WEIGHT * wristCost(handL, sg) + PAST_RANGE_COST * over * over;
  cost += ELBOW_HEIGHT_COST * (E.y - S.y) / l1;
  // the upper arm behind the chest's plane, past its range
  const back = -E.clone().sub(S).normalize().dot(new Vector3(0, 0, 1).applyQuaternion(st.rotOf(chest)));
  const backOver = Math.max(0, Math.asin(Math.max(-1, Math.min(1, back))) - 60 * DEG);
  cost += PAST_RANGE_COST * backOver * backOver;
  const armR = st.rig.capsules.get(`${k}_upperarm`)?.radius ?? 0.04 * s;
  for (const b of ['hips', 'spine', 'spine_mid', 'chest']) {
    const cap = capsuleOf(st, b);
    if (cap === null) {
      continue;
    }
    const ab = cap.b.clone().sub(cap.a);
    const t = ab.lengthSq() < 1e-12 ? 0 : Math.max(0, Math.min(1, E.clone().sub(cap.a).dot(ab) / ab.lengthSq()));
    const d = E.distanceTo(cap.a.clone().addScaledVector(ab, t)) - cap.r - armR;
    if (d < 0) {
      cost += TORSO_COST * (d / (0.05 * s)) ** 2;
    }
  }
  return cost;
}

/**
 * Place an arm's wrist at `wrist`: the elbow's swivel (and, for a palm on a
 * surface, the hand's direction) that is most comfortable among
 * SWIVEL_STEPS. This replaces a fixed elbow direction and fingers that
 * followed the forearm: a hand on the thigh flared its elbow and pointed its
 * fingers in at the groin.
 */
/**
 * The default elbow direction for a hand reaching `point` (the hand-tuned
 * rule the solver used before the comfort choice): elbows hang down, swing
 * out and back for low targets beside the body, and come forward under the
 * hand in front of the face. The comfort choice starts from it.
 */
function defaultPole(st: PoseState, k: Side, chest: string, point: Vector3): Vector3 {
  const s = st.rig.height / 1.75;
  const sg = k === 'l' ? 1 : -1;
  const rel = point.clone().sub(st.posOf(chest)).applyQuaternion(st.rotOf(chest).clone().invert());
  const high = Math.max(0, Math.min(1, rel.y / (0.3 * s) + 0.5));
  const front = Math.max(0, Math.min(1, rel.z / (0.12 * s)));
  return new Vector3(sg * (0.75 - 0.35 * high), -0.3 - 0.5 * high, -0.6 + 0.4 * high + 0.9 * high * front)
    .normalize()
    .applyQuaternion(st.rotOf(chest));
}

/**
 * Comfort: cost of an elbow swivel away from the default (per 90 degrees,
 * squared). The default reads as natural in most scenes; comfort moves the
 * elbow off it only for a clear gain (a joint past its range, an elbow in
 * the torso, a wrist turned past its end).
 */
const SWIVEL_PRIOR = 3;

/** Share of an arm's full reach at which elbow swivels are scored (a little bent). */
const SCORE_REACH = 0.92;

/** Length of the bone from `a`'s joint to `b`'s joint. */
function input0Length(st: PoseState, a: string, b: string): number {
  return st.rig.bones.get(b)?.zeroOffset.length() ?? st.posOf(b).distanceTo(st.posOf(a));
}

interface ArmChoice {
  /** swivel (radians from straight down, positive outward) */
  phi: number;
  /** finger direction of a palm on a surface (character space) */
  fingers: Vector3 | null;
  /** its comfort cost (armComfort) */
  cost: number;
}

function placeArm(st: PoseState, k: Side, chest: string, wrist: Vector3, normal: Vector3 | null, prefer: Vector3 | null, keepChoice: ArmChoice | null): ArmChoice {
  const ua = `${k}_upperarm`;
  const fa = `${k}_forearm`;
  const hd = `${k}_hand`;
  const sg = k === 'l' ? 1 : -1;
  const keep = [ua, fa, hd].map((b) => st.local(b).clone());
  const restore = (): void => {
    [ua, fa, hd].forEach((b, i) => st.L.set(b, (keep[i] ?? new Quaternion()).clone()));
    st.fk();
  };
  const a = wrist.clone().sub(st.posOf(ua)).normalize();
  const down = perpUnit(new Vector3(0, -1, 0), a) ?? perpUnit(new Vector3(0, 0, -1).applyQuaternion(st.rotOf(chest)), a) ?? new Vector3(1, 0, 0);
  const side = new Vector3().crossVectors(a, down);
  if (side.dot(new Vector3(sg, 0, 0).applyQuaternion(st.rotOf(chest))) < 0) {
    side.negate();
  }
  const poleAt = (phi: number): Vector3 => down.clone().multiplyScalar(Math.cos(phi)).addScaledVector(side, Math.sin(phi));
  // candidates are scored with the arm at least a little bent: a straight
  // arm puts the elbow in the same place at every swivel, and the choice
  // then fell to the wrist alone, which twisted the arm so that the elbow
  // bent up and out once the solve bent it (a hand on a far shoulder)
  const l1 = input0Length(st, ua, fa);
  const l2 = input0Length(st, fa, hd);
  const S0 = st.posOf(ua);
  const dist = wrist.distanceTo(S0);
  const scoreWrist = dist > SCORE_REACH * (l1 + l2) ? S0.clone().lerp(wrist, (SCORE_REACH * (l1 + l2)) / dist) : wrist;
  let best = { cost: Infinity, phi: 0, hand: null as Quaternion | null, fingers: null as Vector3 | null };
  // a later pass of the same reach keeps the first pass's choice: the wrist
  // moves with the hand's orientation between passes, and choosing again
  // flipped between solutions
  // the default elbow direction, as a swivel in this basis
  const dp = perpUnit(defaultPole(st, k, chest, wrist), a) ?? down;
  const phi0 = Math.atan2(dp.dot(side), dp.dot(down)) / DEG;
  const swivels = keepChoice !== null ? [keepChoice.phi / DEG] : [...SWIVEL_STEPS, phi0];
  for (const phiDeg of swivels) {
    restore();
    solveTwoBone(st, ua, fa, hd, scoreWrist, poleAt(phiDeg * DEG), -1, MAX_ELBOW);
    let hand: Quaternion | null = null;
    let fingers: Vector3 | null = null;
    if (normal !== null) {
      const h = bestHandOn(st, k, normal, prefer, keepChoice?.fingers ?? null);
      hand = h.q;
      fingers = h.fingers;
      st.L.set(hd, hand);
      st.fk();
    }
    const off = Math.abs(((phiDeg - phi0 + 540) % 360) - 180);
    const cost = armComfort(st, k, chest) + SWIVEL_PRIOR * (off / 90) ** 2;
    if (cost < best.cost) {
      best = { cost, phi: phiDeg * DEG, hand, fingers };
    }
  }
  restore();
  solveTwoBone(st, ua, fa, hd, wrist, poleAt(best.phi), -1, MAX_ELBOW);
  if (best.hand !== null) {
    st.L.set(hd, best.hand);
    st.fk();
  }
  return { phi: best.phi, fingers: best.fingers, cost: best.cost };
}

/** How much closer (share of 1.75 m) the other hand must be to take over a reach. */
const HAND_SWAP_MARGIN = 0.08;

/** A hand resting on the figure's own thigh, knee or shin (a pose's rest, free to move). */
function isRestReach(t: ReachTarget | undefined): boolean {
  return t !== undefined && t.point === null && t.selfPart !== null && /_(thigh|knee|shin)$/.test(t.selfPart);
}

/** A target on the figure's own arm or shoulder: crossed arms are deliberate. */
function onOwnArm(t: ReachTarget): boolean {
  return t.point === null && t.selfPart !== null && /_(shoulder|upper_arm|elbow|forearm|wrist|hand)$/.test(t.selfPart);
}

function mirrorName(name: string): string {
  return name.startsWith('left_') ? `right_${name.slice(5)}` : name.startsWith('right_') ? `left_${name.slice(6)}` : name;
}

/**
 * The closer hand reaches. Two reaching hands whose targets are crossed
 * swap them; a single reach goes to the other hand when that hand is free or
 * only resting on the figure's own leg and its shoulder is clearly closer
 * (by HAND_SWAP_MARGIN), measured in the authored pose. A pose's rest and the
 * hand shapes (finger channels) move with the hands. Targets on the
 * figure's own arms are left alone (crossed arms are deliberate). Returns the
 * input unchanged, or with the hands swapped and a note saying so.
 */
export function chooseHands(input: SolveInput): { input: SolveInput; note: string | null } {
  const L = input.reaches.left_hand;
  const R = input.reaches.right_hand;
  if (L === undefined && R === undefined) {
    return { input, note: null };
  }
  const st = new PoseState(input.rig);
  setLocalRotations(st, input.dofs);
  st.fk();
  const s = input.rig.height / 1.75;
  const where = (t: ReachTarget): Vector3 | null => t.point ?? (t.selfPart !== null ? (limbTop(st, t.selfPart)?.pos ?? st.landmark(t.selfPart)?.pos ?? null) : null);
  const shoulder = { l: st.posOf('l_upperarm'), r: st.posOf('r_upperarm') };
  const movable = (t: ReachTarget | undefined): t is ReachTarget => t !== undefined && t.blend === undefined && !isRestReach(t) && !onOwnArm(t);
  let swap = false;
  let note = '';
  if (movable(L) && movable(R)) {
    const pl = where(L);
    const pr = where(R);
    if (pl !== null && pr !== null) {
      const straight = pl.distanceTo(shoulder.l) + pr.distanceTo(shoulder.r);
      const crossed = pl.distanceTo(shoulder.r) + pr.distanceTo(shoulder.l);
      swap = crossed < straight - HAND_SWAP_MARGIN * s;
      note = 'the hands\' targets were crossed: swapped';
    }
  } else {
    for (const [k, t, o] of [['l', L, R], ['r', R, L]] as const) {
      if (!movable(t) || (o !== undefined && !isRestReach(o))) {
        continue;
      }
      const p = where(t);
      const other = k === 'l' ? 'r' : 'l';
      if (p !== null && p.distanceTo(shoulder[other]) < p.distanceTo(shoulder[k]) - HAND_SWAP_MARGIN * s) {
        swap = true;
        note = `the ${other === 'l' ? 'left' : 'right'} hand is closer: it reaches instead`;
      }
    }
  }
  if (!swap) {
    return { input, note: null };
  }
  // a pose's rest on the leg goes to the other hand's own leg
  const moved = (t: ReachTarget | undefined): ReachTarget | undefined => (t === undefined ? undefined : isRestReach(t) && t.selfPart !== null ? { ...t, selfPart: mirrorName(t.selfPart) } : t);
  const reaches: SolveInput['reaches'] = { ...input.reaches };
  delete reaches.left_hand;
  delete reaches.right_hand;
  const nl = moved(R);
  const nr = moved(L);
  if (nl !== undefined) {
    reaches.left_hand = nl;
  }
  if (nr !== undefined) {
    reaches.right_hand = nr;
  }
  // hand shapes follow their hands
  const dofs: Record<string, number> = {};
  for (const [key, v] of Object.entries(input.dofs)) {
    const finger = /^(left|right)_(thumb|index|middle|ring|pinky)/.test(key);
    dofs[finger ? mirrorName(key) : key] = v;
  }
  return { input: { ...input, reaches, dofs }, note };
}

/**
 * Place an arm with its palm on a surface: palm into the surface (outward
 * normal n) at `lift` off `point`, fingers in one of FINGER_STEPS directions
 * in the surface's plane, the elbow at one of SWIVEL_STEPS swivels; the most
 * comfortable combination (armComfort, plus the fingers' preference for the
 * way the hand rests). Each finger direction sets the hand's orientation and
 * so where the wrist must be (the palm is well ahead of the wrist): choosing
 * the swivel for a wrist placed with another orientation, then moving the
 * wrist, gave an arm that could not hold the palm, which the solve escaped by
 * twisting the arm up.
 */
function placeArmOnSurface(st: PoseState, k: Side, chest: string, point: Vector3, n: Vector3, lift: number, prefer: Vector3 | null, keepChoice: ArmChoice | null): ArmChoice {
  const ua = `${k}_upperarm`;
  const fa = `${k}_forearm`;
  const hd = `${k}_hand`;
  const sg = k === 'l' ? 1 : -1;
  const palmDef = LANDMARK_BY_NAME.get(k === 'l' ? 'left_hand' : 'right_hand');
  const keep = [ua, fa, hd].map((b) => st.local(b).clone());
  const restore = (): void => {
    [ua, fa, hd].forEach((b, i) => st.L.set(b, (keep[i] ?? new Quaternion()).clone()));
    st.fk();
  };
  const t1 = perpUnit(new Vector3(0, 0, 1).applyQuaternion(st.rotOf('hips')), n) ?? perpUnit(new Vector3(1, 0, 0), n) ?? new Vector3(0, 0, 1);
  const t2 = new Vector3().crossVectors(n, t1);
  const fixed = keepChoice?.fingers ? perpUnit(keepChoice.fingers, n) : null;
  const fingerDirs: Vector3[] = fixed !== null
    ? [fixed]
    : Array.from({ length: FINGER_STEPS }, (_, i) => t1.clone().multiplyScalar(Math.cos((2 * Math.PI * i) / FINGER_STEPS)).addScaledVector(t2, Math.sin((2 * Math.PI * i) / FINGER_STEPS)));
  const swivels = keepChoice !== null ? [keepChoice.phi / DEG] : SWIVEL_STEPS;
  const l1 = input0Length(st, ua, fa);
  const l2 = input0Length(st, fa, hd);
  // hand zero frame: fingers along -Y, palm facing -sg X
  const X = n.clone().multiplyScalar(sg).normalize();
  type Pick = { cost: number; phi: number; fingers: Vector3; hand: Quaternion; wrist: Vector3; pole: Vector3 };
  let best: Pick | null = null;
  for (const f of fingerDirs) {
    const Y = f.clone().negate();
    const Z = new Vector3().crossVectors(X, Y).normalize();
    const hand = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(X, Y, Z));
    const offset = palmDef === undefined ? new Vector3() : palmDef.offset(st.rig, hd).applyQuaternion(hand);
    const wrist = point.clone().addScaledVector(n, lift).sub(offset);
    restore();
    const S0 = st.posOf(ua);
    const a = wrist.clone().sub(S0).normalize();
    const down = perpUnit(new Vector3(0, -1, 0), a) ?? perpUnit(new Vector3(0, 0, -1).applyQuaternion(st.rotOf(chest)), a) ?? new Vector3(1, 0, 0);
    const side = new Vector3().crossVectors(a, down);
    if (side.dot(new Vector3(sg, 0, 0).applyQuaternion(st.rotOf(chest))) < 0) {
      side.negate();
    }
    const dist = wrist.distanceTo(S0);
    const scoreWrist = dist > SCORE_REACH * (l1 + l2) ? S0.clone().lerp(wrist, (SCORE_REACH * (l1 + l2)) / dist) : wrist;
    const along = prefer === null ? 1 : f.dot(prefer);
    const fingerCost = FINGER_PREFERENCE * (1 - along) / 2 + FINGERS_BACK_COST * Math.max(0, -along) ** 2;
    // the default elbow direction, as a swivel in this basis
    const dp = perpUnit(defaultPole(st, k, chest, point), a) ?? down;
    const phi0 = Math.atan2(dp.dot(side), dp.dot(down)) / DEG;
    const candidates = keepChoice !== null ? swivels : [...swivels, phi0];
    for (const phiDeg of candidates) {
      const pole = down.clone().multiplyScalar(Math.cos(phiDeg * DEG)).addScaledVector(side, Math.sin(phiDeg * DEG));
      restore();
      solveTwoBone(st, ua, fa, hd, scoreWrist, pole, -1, MAX_ELBOW);
      st.setWorld(hd, hand);
      st.fk();
      const off = Math.abs(((phiDeg - phi0 + 540) % 360) - 180);
      const cost = armComfort(st, k, chest) + fingerCost + SWIVEL_PRIOR * (off / 90) ** 2;
      if (best === null || cost < best.cost) {
        best = { cost, phi: phiDeg * DEG, fingers: f.clone(), hand, wrist, pole };
      }
    }
  }
  restore();
  if (best === null) {
    return { phi: 0, fingers: null, cost: Infinity };
  }
  solveTwoBone(st, ua, fa, hd, best.wrist, best.pole, -1, MAX_ELBOW);
  st.setWorld(hd, best.hand);
  st.fk();
  return { phi: best.phi, fingers: best.fingers, cost: best.cost };
}

/** Rotate bone `b` about world axis `a` (through its joint) by `rad`. */
function turnBone(st: PoseState, b: string, a: Vector3, rad: number): void {
  st.setWorld(b, rotRad(a, rad).multiply(st.rotOf(b)));
  st.fk();
}

/** Angle (radians) to rotate vector s about axis a so that it becomes horizontal. */
function levelAngle(s: Vector3, a: Vector3): number {
  let e1 = new Vector3().crossVectors(UP, a);
  if (e1.lengthSq() < 1e-8) {
    return 0;
  }
  e1.normalize();
  if (e1.dot(s) < 0) {
    e1 = e1.negate();
  }
  const e2 = new Vector3().crossVectors(a, e1);
  return -Math.atan2(s.dot(e2), s.dot(e1));
}

function footSide(k: Side): 'left' | 'right' {
  return k === 'l' ? 'left' : 'right';
}

/** Lowest of a foot's sole points (heel, ball, toe tip). */
function footLowest(st: PoseState, k: Side): number {
  // the foot's skin, sampled from the mesh (RigData.skin): what touches the
  // floor, shoe or bare foot, whatever its shape
  const skin = skinLowest(st, st.rig.skin.regions.get(`${k}_foot`));
  if (Number.isFinite(skin)) {
    return skin;
  }
  const s = footSide(k);
  let m = Infinity;
  for (const p of ['heel', 'ball_sole', 'toes']) {
    const lm = st.landmark(`${s}_${p}`);
    if (lm !== undefined) {
      m = Math.min(m, lm.pos.y);
    }
  }
  return m;
}

/** Width (meters) of the smooth minimum over skin samples. */
const SKIN_SOFT_MIN = 0.0005;

/**
 * Lowest of a set of skin samples, smooth as the lowest one changes, or
 * Infinity for none. A softmax-weighted mean of the heights: within one
 * width above the lowest sample however many samples lie near it. (A
 * log-sum-exp minimum sits below the lowest by width * ln(count), which for
 * the hundreds of samples of a flat sole was millimetres.)
 */
function skinLowest(st: PoseState, samples: number[] | undefined): number {
  if (samples === undefined || samples.length === 0) {
    return Infinity;
  }
  return softMinMean(samples.map((i) => st.skinPoint(i).y), SKIN_SOFT_MIN);
}

/** Softmax-weighted mean of values (weights exp(-(v - min) / width)): a smooth minimum without count bias. */
export function softMinMean(values: number[], width: number): number {
  const m = Math.min(...values);
  let sw = 0;
  let sv = 0;
  for (const v of values) {
    const w = Math.exp(-(v - m) / width);
    sw += w;
    sv += w * v;
  }
  return sv / sw;
}

/** Pole for leg IK that keeps the knee pointing where it points now. */
function kneePole(st: PoseState, k: Side): Vector3 {
  // the thigh's own forward axis, not the knee's offset from the hip-ankle
  // line: on a nearly straight leg that offset is noise and can point
  // backwards, which twists the whole thigh half a turn
  return new Vector3(0, 0, 1).applyQuaternion(st.rotOf(`${k}_thigh`));
}

/** Move a foot vertically by dy with leg IK, keeping the knee direction. */
function shiftFoot(st: PoseState, k: Side, dy: number): void {
  const ankle = st.posOf(`${k}_foot`).clone();
  ankle.y += dy;
  solveTwoBone(st, `${k}_thigh`, `${k}_shin`, `${k}_foot`, ankle, kneePole(st, k), 1, MAX_KNEE);
}

// ------------------------------------------------------------ foot planning
//
// Standing, walking and running plan each foot the way game-engine foot
// placement does: a plant weight that goes smoothly from 1 (on its surface)
// to 0 (airborne) with the foot's height, and a planted foot (sole at its
// roll, or flat, or on the ball with the toes flat) on the surface. The
// full-body refinement (fullBody.ts) then pulls the ankle toward the
// animated ankle blended with the planted one by that weight, and holds the
// planted orientation, with the pelvis and both legs solved together.
// Every step is continuous in the animated pose, so the result changes
// continuously with the gait phase.

/** Feet this high or more above the floor are not planted at all. */
const PLANT_RANGE = 0.05;
/**
 * Plant range of a foot whose ball pivot is at its limit (toe-off): it can no
 * longer stay down by raising its heel, so it lets go of the floor quickly
 * instead of the leg straightening to hold it there.
 */
const TOE_OFF_RANGE = 0.01;
/** Heel lift where a planted foot changes from sole-flat to on-the-ball. */
const HEEL_FLAT = 0.04;
const HEEL_BALL = 0.1;

function smoothstep(a: number, b: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}


interface FootPlan {
  k: Side;
  /** plant weight (position) */
  w: number;
  /** orientation weight: how far the foot has turned toward the floor */
  wo: number;
  /** animated ankle, character space */
  animAnkle: Vector3;
  /** ankle of the fully planted foot (sole on the floor), character space */
  plantedAnkle: Vector3;
  /** blended foot world rotation and toes local rotation */
  footRot: Quaternion;
  toesLocal: Quaternion | null;
}

/**
 * Toes lie on the floor as they do when standing flat: the toe line (toe
 * joint to tip) keeps its standing pitch while the heel rises. Blended in as
 * the foot comes onto its ball (roll 0 to 0.25), from the toes' animated
 * rotation `animToes`: the blend is partial, so it must start from the same
 * rotation every time, or applying it twice (orientPlanted, then the ball
 * pivot) would flatten the toes further than once.
 */
function flattenToes(st: PoseState, k: Side, roll: number, animToes: Quaternion): void {
  const toesBone = `${k}_toes`;
  if (!st.has(toesBone)) {
    return;
  }
  st.L.set(toesBone, animToes.clone());
  st.fk();
  const tip = st.landmark(`${footSide(k)}_toes`)?.pos;
  if (tip === undefined) {
    return;
  }
  const taxis = new Vector3(1, 0, 0).applyQuaternion(st.rotOf(toesBone)).normalize();
  const rest = restToePitch(st, k);
  const target = floorHeading(taxis).multiplyScalar(Math.cos(rest)).addScaledVector(UP, -Math.sin(rest));
  const flat = signedAngleAbout(tip.clone().sub(st.posOf(toesBone)), target, taxis);
  turnBone(st, toesBone, taxis, smoothstep(0, 0.25, roll) * flat);
}

/**
 * Pitch (radians, positive = tip down) of the toe line, from the toe joint to
 * the toe tip, when the figure stands with flat feet: the anatomical zero
 * pose, in which the zero frame is the character frame.
 */
function restToePitch(st: PoseState, k: Side): number {
  const end = st.rig.ends.get(`${k}_toes_end`);
  if (end === undefined) {
    return 0;
  }
  const o = end.zeroOffset;
  return Math.atan2(-o.y, Math.hypot(o.x, o.z));
}

/**
 * Horizontal direction a foot (or toes) with lateral axis `axis` points along
 * on the floor: perpendicular to the axis, toward the figure's front (+Z).
 */
function floorHeading(axis: Vector3): Vector3 {
  const f = new Vector3().crossVectors(axis, UP);
  f.y = 0;
  if (f.lengthSq() < 1e-8) {
    return new Vector3(0, 0, 1);
  }
  f.normalize();
  return f.z < 0 ? f.negate() : f;
}

/** Signed angle (radians) about `axis` that turns `from` toward `to` (both projected off the axis). */
function signedAngleAbout(from: Vector3, to: Vector3, axis: Vector3): number {
  const a = from.clone().sub(axis.clone().multiplyScalar(from.dot(axis)));
  const b = to.clone().sub(axis.clone().multiplyScalar(to.dot(axis)));
  if (a.lengthSq() < 1e-10 || b.lengthSq() < 1e-10) {
    return 0;
  }
  return Math.atan2(axis.dot(new Vector3().crossVectors(a, b)), a.dot(b));
}

/**
 * Turn a foot (and its toes) the way it meets the floor when planted: to the
 * declared roll's pitch, or, without one, sole flat / toes flat on the ball
 * depending on how high the heel is.
 */
function orientPlanted(st: PoseState, k: Side, roll: number | undefined): void {
  const side = footSide(k);
  const foot = `${k}_foot`;
  const toesBone = `${k}_toes`;
  const hasToes = st.has(toesBone);
  const heel = st.landmark(`${side}_heel`)?.pos;
  const ball = st.landmark(`${side}_ball_sole`)?.pos;
  if (heel !== undefined && ball !== undefined && roll !== undefined) {
    // declared foot roll: the sole meets the floor at the roll's pitch
    // (heel down and toes up, flat, or heel up), toes flat once on the ball
    // Targets are explicit directions (the foot's heading on the floor,
    // pitched by the roll), not "make it level", which has two solutions and
    // flips when the animated foot points past vertical.
    const { pitch } = footRollAngles(roll);
    const axis = new Vector3(1, 0, 0).applyQuaternion(st.rotOf(foot)).normalize();
    const heading = floorHeading(axis);
    const sole = heading.clone().multiplyScalar(Math.cos(pitch * DEG)).addScaledVector(UP, -Math.sin(pitch * DEG));
    const animToes = hasToes ? st.local(toesBone).clone() : null;
    turnBone(st, foot, axis, signedAngleAbout(ball.clone().sub(heel), sole, axis));
    if (animToes !== null) {
      flattenToes(st, k, roll, animToes);
    }
  } else if (heel !== undefined && ball !== undefined) {
    const onBall = smoothstep(HEEL_FLAT, HEEL_BALL, heel.y - ball.y);
    const axis = new Vector3(1, 0, 0).applyQuaternion(st.rotOf(foot)).normalize();
    const level = levelAngle(ball.clone().sub(heel), axis);
    turnBone(st, foot, axis, (1 - onBall) * Math.max(-0.6, Math.min(0.6, level)));
    const tip = st.landmark(`${side}_toes`)?.pos;
    const ballNow = st.landmark(`${side}_ball_sole`)?.pos;
    if (hasToes && tip !== undefined && ballNow !== undefined) {
      const taxis = new Vector3(1, 0, 0).applyQuaternion(st.rotOf(toesBone)).normalize();
      const toeAng = levelAngle(tip.clone().sub(ballNow), taxis);
      turnBone(st, toesBone, taxis, onBall * Math.max(-0.9, Math.min(0.9, toeAng)));
    }
  }
}

/** Lowest sole point of a foot if it were turned as when planted (the foot is left as it was). */
function plantedLowest(st: PoseState, k: Side, roll: number | undefined): number {
  const foot = `${k}_foot`;
  const toesBone = `${k}_toes`;
  const footLocal = st.local(foot).clone();
  const toesLocal = st.has(toesBone) ? st.local(toesBone).clone() : null;
  orientPlanted(st, k, roll);
  const y = footLowest(st, k);
  st.L.set(foot, footLocal);
  if (toesLocal !== null) {
    st.L.set(toesBone, toesLocal);
  }
  st.fk();
  return y;
}

/** A foot turns toward the floor over this height above it, before it plants. */
const ORIENT_RANGE = 0.15;

/**
 * Steepest a foot on its ball pivots before it leaves the floor (toe-off;
 * about 50-60 degrees in walking). Steeper, the ball barely moves as the
 * heel rises and the pivot would swing the foot abruptly.
 */
const MAX_BALL_PITCH = 55 * DEG;

/**
 * Ball pivot (like the foot-roll control of animation rigs; the forefoot
 * rocker of gait): a foot with a declared roll that is on its ball and held
 * above the floor by the leg lets its heel rise further
 * about the ankle, keeping the toes flat, until the ball reaches the floor or
 * the foot is as steep as it gets. Toe-off then follows from the leg lifting
 * the foot, not from a fixed timing. Continuous in the foot's height.
 *
 * Returns how far the pivot is at its limit (0 to 1, continuous), scaled by
 * its strength: a foot at the limit cannot stay on the floor by pivoting any
 * more, so its plant weight fades over TOE_OFF_RANGE instead of PLANT_RANGE.
 */
function ballPivot(st: PoseState, k: Side, targetY: number, roll: number, animToes: Quaternion | null): number {
  const strength = smoothstep(0.05, 0.3, roll);
  if (strength <= 0 || footLowest(st, k) - targetY <= 0) {
    return 0;
  }
  const side = footSide(k);
  const foot = `${k}_foot`;
  const toesBone = `${k}_toes`;
  const heel = st.landmark(`${side}_heel`)?.pos;
  const ball = st.landmark(`${side}_ball_sole`)?.pos;
  if (heel === undefined || ball === undefined) {
    return 0;
  }
  const pitchNow = Math.atan2(heel.y - ball.y, Math.hypot(ball.x - heel.x, ball.z - heel.z));
  const maxExtra = Math.max(0, MAX_BALL_PITCH - pitchNow);
  if (maxExtra <= 0) {
    return strength;
  }
  const axis = new Vector3(1, 0, 0).applyQuaternion(st.rotOf(foot)).normalize();
  const footLocal = st.local(foot).clone();
  const toesLocal = st.has(toesBone) ? st.local(toesBone).clone() : null;
  const tryExtra = (e: number): number => {
    st.L.set(foot, footLocal);
    if (toesLocal !== null) {
      st.L.set(toesBone, toesLocal);
    }
    st.fk();
    turnBone(st, foot, axis, e);
    if (animToes !== null) {
      flattenToes(st, k, roll, animToes);
    }
    return footLowest(st, k) - targetY;
  };
  // the lowest sole point comes down as the heel rises: bisect for contact
  let lo = 0;
  let hi = maxExtra;
  if (tryExtra(hi) > 0) {
    lo = hi;
  } else {
    for (let i = 0; i < 14; i++) {
      const mid = (lo + hi) / 2;
      if (tryExtra(mid) > 0) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
  }
  tryExtra(strength * lo);
  // the share of the available pivot the contact needs, near 1: at the limit
  return strength * smoothstep(0.85, 1, lo / maxExtra);
}

/**
 * Target for one foot: orientation blended between animated and planted
 * (the declared roll's pitch, or sole flat for a low heel and toes bent flat
 * for a raised one), ankle lowered or raised by the weighted amount that puts
 * the sole on targetY. Leaves the leg as animated. Heights are the foot's
 * skin (footLowest).
 */
function planFoot(st: PoseState, k: Side, targetY: number, roll: number | undefined): FootPlan {
  const foot = `${k}_foot`;
  const toesBone = `${k}_toes`;
  const hasToes = st.has(toesBone);
  const animFootLocal = st.local(foot).clone();
  const animFootRot = st.rotOf(foot).clone();
  const animToesLocal = hasToes ? st.local(toesBone).clone() : null;
  const ankle = st.posOf(foot).clone();
  // how far the animated foot is behind the hip: a gait foot toes off well
  // behind it, while a foot standing on tiptoe is under it
  const fwd = new Vector3(0, 0, 1).applyQuaternion(st.rotOf('hips'));
  fwd.y = 0;
  const behind = fwd.lengthSq() < 1e-8 ? 0 : st.posOf(`${k}_thigh`).clone().sub(ankle).dot(fwd.normalize());
  const s = st.rig.height / 1.75;
  const trailing = smoothstep(0.1 * s, 0.2 * s, behind);
  orientPlanted(st, k, roll);
  let toeOff = 0;
  if (roll !== undefined && roll > 0) {
    toeOff = trailing * ballPivot(st, k, targetY, roll, animToesLocal);
  }
  const lowest = footLowest(st, k);
  const lift = targetY - lowest;
  // weights from the height the planted sole would have: position plants
  // over PLANT_RANGE (TOE_OFF_RANGE for a foot whose ball pivot is at its
  // limit), orientation turns toward the floor over ORIENT_RANGE
  const h = lowest - targetY;
  const w = 1 - smoothstep(0, PLANT_RANGE + toeOff * (TOE_OFF_RANGE - PLANT_RANGE), h);
  const wo = 1 - smoothstep(0, ORIENT_RANGE, h);
  const plantedFootRot = st.rotOf(foot).clone();
  const plantedToesLocal = hasToes ? st.local(toesBone).clone() : null;

  // back to the animated foot; the refinement applies the plan
  st.L.set(foot, animFootLocal);
  if (hasToes && animToesLocal !== null) {
    st.L.set(toesBone, animToesLocal);
  }
  st.fk();
  return {
    k,
    w,
    wo,
    animAnkle: ankle,
    plantedAnkle: ankle.clone().add(new Vector3(0, lift, 0)),
    footRot: animFootRot.clone().slerp(plantedFootRot, wo),
    toesLocal: animToesLocal === null || plantedToesLocal === null ? null : animToesLocal.clone().slerp(plantedToesLocal, wo),
  };
}

function resolveReach(st: PoseState, t: ReachTarget): { point: Vector3; normal: Vector3 | null; weight: number } | null {
  if (t.point !== null) {
    return { point: t.point.clone(), normal: t.normal, weight: 1 };
  }
  if (t.selfPart !== null) {
    // a palm on the figure's own thigh, knee or shin rests on its top
    const lm = limbTop(st, t.selfPart, t.restAngle) ?? st.landmark(t.selfPart);
    if (lm !== undefined) {
      return { point: lm.pos, normal: lm.normal, weight: 1 };
    }
  }
  if (t.blend !== undefined && t.blend.length > 0) {
    // weighted mix of landmarks (blended poses)
    const point = new Vector3();
    const normal = new Vector3();
    let total = 0;
    for (const b of t.blend) {
      const lm = limbTop(st, b.part) ?? st.landmark(b.part);
      if (lm === undefined) {
        continue;
      }
      point.addScaledVector(lm.pos, b.weight);
      if (lm.normal !== null) {
        normal.addScaledVector(lm.normal, b.weight);
      }
      total += b.weight;
    }
    if (Math.abs(total) < 1e-6) {
      return null;
    }
    point.multiplyScalar(1 / total);
    return { point, normal: normal.lengthSq() > 1e-8 ? normal.normalize() : null, weight: Math.max(0, Math.min(1, total)) };
  }
  return null;
}

// ------------------------------------------------- goals for the refinement

/** Width (meters) of the smooth minimum that grounds a standing body on its feet. */
const SOFT_MIN_WIDTH = 0.004;

/** Smooth minimum of values (log-sum-exp), within width * ln(count) below the true minimum. */
function softMin(values: number[], width: number): number {
  if (values.length === 0) {
    return Infinity;
  }
  const m = Math.min(...values);
  let sum = 0;
  for (const v of values) {
    sum += Math.exp(-(v - m) / width);
  }
  return m - width * Math.log(sum);
}

/** Highest surface a single foot steps onto, as a share of the figure's height. */
const MAX_STEP = 0.3;

/**
 * Height a foot stands at: the floor, or the top of a box or step under the
 * middle of its sole, if no higher than a step above the floor.
 */
function surfaceUnderFoot(st: PoseState, k: Side, floorY: number, surfaces: Box[]): number {
  const side = footSide(k);
  const heel = st.landmark(`${side}_heel`)?.pos;
  const ball = st.landmark(`${side}_ball_sole`)?.pos;
  if (heel === undefined || ball === undefined) {
    return floorY;
  }
  const mid = heel.clone().lerp(ball, 0.5);
  let y = floorY;
  for (const b of surfaces) {
    const c = Math.cos(b.yaw);
    const s = Math.sin(b.yaw);
    const dx = mid.x - b.center.x;
    const dz = mid.z - b.center.z;
    const lx = c * dx - s * dz;
    const lz = s * dx + c * dz;
    const top = b.center.y + b.half.y;
    if (Math.abs(lx) <= b.half.x && Math.abs(lz) <= b.half.z && top > floorY && top - floorY <= MAX_STEP * st.rig.height) {
      y = Math.max(y, top);
    }
  }
  return y;
}

/**
 * Legs the animation puts into each other (a heavy body's thighs meeting in
 * a stride, crossed feet) are turned apart at the hips before the
 * refinement, which then only keeps them from going further into each other
 * (see fullBody.ts: pushing them apart there, from deep inside a stiff
 * penalty, made the solve choose a different way round from one phase to
 * the next). The turn is shared by how free each leg is: a swinging leg goes
 * around a planted one, and two planted feet slide apart equally. It is a
 * continuous function of the overlap: each of two passes turns by the
 * overlap over its lever from the hips, combined over pairs by a 4-norm
 * (close to the largest, without a jump as pairs start or stop touching).
 */
function repairLegOverlap(st: PoseState, pin: Map<Side, number>): void {
  const allowance = restOverlaps(st.rig);
  const pairs = collisionPairs('leg').filter(([m, o]) => isLegLegPair(m, o));
  const s = st.rig.height / 1.75;
  for (let pass = 0; pass < 2; pass++) {
    let sum4 = 0;
    for (const [m, o] of pairs) {
      const A = capsuleOf(st, m);
      const B = capsuleOf(st, o);
      const la = limbOf(m);
      const lb = limbOf(o);
      if (A === null || B === null || la === null || lb === null) {
        continue;
      }
      const { pa, pb } = closestSegments(A.a, A.b, B.a, B.b);
      const excess = A.r + B.r - COLLISION_MARGIN - pa.distanceTo(pb) - (allowance.get(`${m}|${o}`) ?? 0);
      if (excess <= 0) {
        continue;
      }
      const lever = (pa.distanceTo(st.posOf(`${la.side}_thigh`)) + pb.distanceTo(st.posOf(`${lb.side}_thigh`))) / 2;
      sum4 += (excess / Math.max(lever, 0.1 * s)) ** 4;
    }
    const total = sum4 ** 0.25;
    if (total <= 1e-6) {
      return;
    }
    const freeL = 1 - (pin.get('l') ?? 0);
    const freeR = 1 - (pin.get('r') ?? 0);
    const shareL = freeL + freeR < 1e-6 ? 0.5 : freeL / (freeL + freeR);
    // turning about the pelvis's forward axis takes the left leg out to its
    // left and the right leg out to its right
    const fwd = AZ.clone().applyQuaternion(st.rotOf('hips'));
    if (st.has('l_thigh')) {
      turnBone(st, 'l_thigh', fwd, total * shareL);
    }
    if (st.has('r_thigh')) {
      turnBone(st, 'r_thigh', fwd, -total * (1 - shareL));
    }
  }
}

/**
 * A reaching foot's goal. On a surface (the target has a normal) the foot
 * stands level, centred on the target, its lowest sole point on the
 * surface. Elsewhere (kicking a ball) the ankle holds its target in the
 * foot's current orientation.
 */
function footReachGoal(st: PoseState, k: Side, tgt: { point: Vector3; normal: Vector3 | null; weight: number } | null, ankleTarget: Vector3 | undefined): { goal: FootGoal; soleY: number | null } | null {
  if (tgt === null) {
    return null;
  }
  const foot = `${k}_foot`;
  if (tgt.normal === null || tgt.weight < 1) {
    const ankle = ankleTarget ?? tgt.point.clone().add(new Vector3(0, st.rig.ankleHeight[k], 0));
    return { goal: { k, w: 1, ankle, rot: st.rotOf(foot).clone() }, soleY: null };
  }
  const keep = st.local(foot).clone();
  orientPlanted(st, k, 0);
  const heel = st.landmark(`${footSide(k)}_heel`)?.pos;
  const ball = st.landmark(`${footSide(k)}_ball_sole`)?.pos;
  let result: { goal: FootGoal; soleY: number | null } | null = null;
  if (heel !== undefined && ball !== undefined) {
    const centre = heel.clone().lerp(ball, 0.5);
    const ankle = st.posOf(foot).clone();
    ankle.x += tgt.point.x - centre.x;
    ankle.z += tgt.point.z - centre.z;
    ankle.y += tgt.point.y - footLowest(st, k);
    result = { goal: { k, w: 1, ankle, rot: st.rotOf(foot).clone() }, soleY: tgt.point.y };
  }
  st.L.set(foot, keep);
  st.fk();
  return result;
}

// --------------------------------------------------------------- supports

/**
 * Points of a supporting part that can rest on a surface; the lowest of them
 * (a smooth minimum in the refinement) touches it.
 */
function contactPoints(part: SupportPart): string[] {
  switch (part) {
    case 'seat':
      return ['seat'];
    case 'back':
      return ['back', 'lower_back', 'back_of_head'];
    case 'front':
      return ['chest', 'belly'];
    case 'left_knee':
    case 'right_knee':
      return [part];
    case 'left_hand':
    case 'right_hand':
      return [part];
    case 'left_foot':
    case 'right_foot': {
      // the sole, and the instep and edges a resting foot can lie on
      const side = part === 'left_foot' ? 'left' : 'right';
      return [`${side}_heel`, `${side}_ball_sole`, `${side}_toes`, `${side}_instep`, `${side}_foot_outer`, `${side}_foot_inner`];
    }
  }
}

/**
 * Radius (share of the 1.75 m height scale) of the skin patch around each
 * contact landmark: the kneecap and top of the shin, the whole back, the
 * back of the head, the chest and belly.
 */
const PATCH_RADIUS: Record<string, number> = {
  left_knee: 0.07, right_knee: 0.07, back: 0.15, lower_back: 0.15, back_of_head: 0.09, chest: 0.15, belly: 0.15,
};

const patchCache = new WeakMap<RigData, Map<SupportPart, number[]>>();

/**
 * Skin samples a supporting part rests on: the feet, hands and seat have
 * regions of their own; a knee, the back or the front take the body's
 * samples within a radius of their contact landmarks, chosen in the zero
 * pose. Empty when the mesh has none there (a robe covers the seat).
 */
function contactSamples(st: PoseState, part: SupportPart): number[] {
  const skin = st.rig.skin;
  switch (part) {
    case 'left_foot':
      return skin.regions.get('l_foot') ?? [];
    case 'right_foot':
      return skin.regions.get('r_foot') ?? [];
    case 'left_hand':
      return skin.regions.get('l_hand') ?? [];
    case 'right_hand':
      return skin.regions.get('r_hand') ?? [];
    case 'seat':
      return skin.regions.get('seat') ?? [];
    default:
      break;
  }
  let cache = patchCache.get(st.rig);
  if (cache === undefined) {
    cache = new Map();
    patchCache.set(st.rig, cache);
  }
  const cached = cache.get(part);
  if (cached !== undefined) {
    return cached;
  }
  const zero = new PoseState(st.rig);
  zero.fk();
  const s = st.rig.height / 1.75;
  const centres = contactPoints(part)
    .map((name) => ({ at: zero.landmark(name)?.pos, r: (PATCH_RADIUS[name] ?? 0.1) * s }))
    .filter((c): c is { at: Vector3; r: number } => c.at !== undefined);
  // a kneeling body rests on the knee and the front of the shin together:
  // with the knee's patch alone, lower shin skin under it went into the
  // floor while the knee was held on it
  const shin = part === 'left_knee' ? 'l_shin' : part === 'right_knee' ? 'r_shin' : null;
  const shinPos = shin === null ? null : zero.posOf(shin);
  const out = (skin.regions.get('body') ?? []).filter((i) => {
    const p = zero.skinPoint(i);
    if (centres.some((c) => p.distanceTo(c.at) < c.r)) {
      return true;
    }
    return shin !== null && shinPos !== null && zero.skinBone(i) === shin && p.z > shinPos.z;
  });
  cache.set(part, out);
  return out;
}

/** Lowest point of a part in the current pose: its skin, or its contact landmarks without skin. */
function partLowest(st: PoseState, part: SupportPart): number {
  const skin = skinLowest(st, contactSamples(st, part));
  if (Number.isFinite(skin)) {
    return skin;
  }
  let m = Infinity;
  for (const name of contactPoints(part)) {
    const lm = st.landmark(name);
    if (lm !== undefined) {
      m = Math.min(m, lm.pos.y);
    }
  }
  return m;
}

/**
 * Supports from the input, or, for a caller that gives only a ground mode,
 * from it: the feet, the seat, or for 'lowest' every part within 3 cm of the
 * lowest one in the pose.
 */
function supportsOf(st: PoseState, input: SolveInput): Set<SupportPart> {
  const out = new Set<SupportPart>();
  if (input.supports !== undefined) {
    for (const p of SUPPORT_PARTS) {
      if ((input.supports[p] ?? 0) > 0) {
        out.add(p);
      }
    }
    if (out.size > 0) {
      return out;
    }
  }
  if (input.ground === 'feet') {
    out.add('left_foot');
    out.add('right_foot');
    if (input.sit === true) {
      out.add('seat');
    }
  } else if (input.ground === 'seat') {
    out.add('seat');
  } else {
    const lows = SUPPORT_PARTS.map((p) => ({ p, y: partLowest(st, p) }));
    const m = Math.min(...lows.map((l) => l.y));
    const near = 0.03 * (st.rig.height / 1.75);
    for (const l of lows) {
      if (l.y < m + near) {
        out.add(l.p);
      }
    }
  }
  return out;
}

/**
 * A resting foot (seated, kneeling) plants by its height above the floor
 * over this range, as a share of the figure's height: feet within reach rest
 * on the floor, and a short figure's feet on a tall seat dangle.
 */
const REST_RANGE: [number, number] = [0.08, 0.15];
/** Acceptable error of a resting foot's contact (meters): looser than the parts the body rests on. */
const REST_FOOT_TOL = 0.002;

/** A hand target this close to a prop or the floor (meters, scaled with the figure) rests on it. */
const SURFACE_SNAP = 0.04;
/** A look to the side: the head's comfortable turn (degrees), and the most the trunk adds. */
const LOOK_HEAD_TURN = 70;
/** The part of a look the eyes take (degrees), as the solve's gaze slack. */
const LOOK_EYES = 20;
const LOOK_TRUNK_TURN = 40;
/** Widest prop (share of 1.75 m) a hand grips rather than lays its palm on. */
const GRIP_THIN = 0.12;
/** Sides of a gripped pole tried (around its axis). */
const GRIP_SIDES = 12;
/** How far (degrees) a palm on another figure may tilt from the part's normal. */
const FIGURE_CONE = 60;
/**
 * How far (degrees) a palm holding another figure's limb (a hand, a wrist)
 * may turn from the part's normal (its target is approached mostly from
 * above, below). At 110, when the target was approached from the reacher's
 * side, passive tension in the forearm turned the proposer's palm to the
 * cone's edge, square to her hand.
 */
const FIGURE_LIMB_CONE = 60;
/** Height (share of 1.75 m) of a fist's palm centre over the surface its knuckles rest on. */
const FIST_PALM_HEIGHT = 0.035;
/** How far (degrees) a fist's palm may turn from facing the body. */
const FIST_CONE = 50;
/** How far (degrees) a gripping palm may tilt from the side it grips. */
const GRIP_CONE = 40;

/** How far (share of 1.75 m) a resting foot may slide on the floor, as the tolerance of its position. */
const REST_FOOT_SLIDE = 0.015;

/** A hand reaching the far side of the body starts at least this far (share of 1.75 m) in front of the chest. */
const CROSS_FRONT = 0.15;

/**
 * A hand reaching a point outside the body with no surface given, but within
 * a few centimetres of a prop or the floor (a point "on the table" written as
 * a little above it), rests on the nearest such surface: the target moves
 * onto it and takes its outward normal, so the palm lies flat on it. A hand
 * left in its relaxed shape just above a table had its curled fingers in the
 * table top, and the solve bent them every which way to get them out.
 */
function onSurface(t: ReachTarget, obstacles: Box[], floorY: number, s: number): ReachTarget {
  if (t.point === null || t.normal !== null) {
    return t;
  }
  let best: { d: number; normal: Vector3; box: Box | null } | null = null;
  const floorD = t.point.y - floorY;
  if (floorD > -0.02 && floorD < SURFACE_SNAP * s) {
    best = { d: floorD, normal: new Vector3(0, 1, 0), box: null };
  }
  for (const b of obstacles) {
    const { d, grad } = boxDistance(t.point, b);
    if (d > -0.02 && d < SURFACE_SNAP * s && (best === null || d < best.d)) {
      best = { d, normal: grad, box: b };
    }
  }
  if (best === null) {
    return t;
  }
  const point = t.point.clone().addScaledVector(best.normal, -best.d);
  // a thin upright prop (thinner than a hand is long, taller than wide), on
  // its side: gripped, not pressed with a flat palm
  const b = best.box;
  if (b !== null && Math.abs(best.normal.y) < 0.5 && 2 * Math.max(b.half.x, b.half.z) < GRIP_THIN * s && b.half.y > Math.max(b.half.x, b.half.z)) {
    const center = new Vector3(b.center.x, point.y, b.center.z);
    return { ...t, point, normal: best.normal.clone(), grip: { center, radius: Math.max(b.half.x, b.half.z) } };
  }
  return { ...t, point, normal: best.normal.clone() };
}

/**
 * A hand reach as a goal for the refinement: a point outside the body, or
 * landmarks of this body. A blended goal of less than full weight (moving
 * only part of the way from the pose's own hand) stays with the analytic
 * arm IK that started it.
 */
function handGoal(k: Side, t: ReachTarget): HandGoal | null {
  if (t.point !== null) {
    return { k, point: t.point.clone(), parts: [], normal: t.normal, cone: t.cone };
  }
  if (t.selfPart !== null) {
    return { k, point: null, parts: [{ part: t.selfPart, weight: 1 }], normal: null, restAngle: t.restAngle };
  }
  if (t.blend !== undefined && t.blend.length > 0) {
    const total = t.blend.reduce((a, b) => a + b.weight, 0);
    if (total < 1 - 1e-6) {
      return null;
    }
    return { k, point: null, parts: t.blend.map((b) => ({ part: b.part, weight: b.weight / total })), normal: null };
  }
  return null;
}

// ---------------------------------------------------------------- solve

export function solvePose(authored: SolveInput): SolveOutput {
  // the closer hand reaches (chooseHands); the output says what was solved
  const chosen = chooseHands(authored);
  // a hand holding another figure's limb (a hand, a wrist) covers it from
  // above or cradles it from below, whichever the held limb's turn and the
  // bodies' shapes allow: both are solved and the one that ends better kept.
  // Always from above, a proposer covering an offered hand ran his fingers
  // into her wrist and stood his hand on edge instead
  const holdsLimb = Object.values(chosen.input.reaches).some((t) => t !== undefined && isLimbPart(t.figurePart));
  let out = solvePoseInner(chosen.input, 1);
  if (holdsLimb) {
    const above = { out, objective: refineStats.objective, stats: { ...refineStats } };
    const below = solvePoseInner(chosen.input, -1);
    if (refineStats.objective < above.objective) {
      out = below;
    } else {
      Object.assign(refineStats, above.stats);
    }
  }
  return { ...out, reaches: out.reaches ?? chosen.input.reaches, handNote: chosen.note };
}

function isLimbPart(part: string | undefined): boolean {
  return part !== undefined && /_(hand|wrist|forearm|elbow|upper_arm|ankle|shin)$/.test(part);
}

/**
 * One solve. `limbApproach`: which side a hand holding another figure's
 * limb comes from, 1 above, -1 below (solvePose tries both).
 */
function solvePoseInner(input: SolveInput, limbApproach: 1 | -1): SolveOutput {
  const st = new PoseState(input.rig);
  const s = input.rig.height / 1.75;
  const floorY = input.support?.floorY ?? 0;
  // a hand reaching a point just off a prop or the floor rests on it
  const reaches = { ...input.reaches };
  for (const side of ['left', 'right'] as const) {
    const t = reaches[`${side}_hand`];
    if (t !== undefined) {
      reaches[`${side}_hand`] = onSurface(t, input.obstacles ?? [], floorY, s);
    }
  }
  // a fist set on a surface (a three-point landing, knuckles on a desk)
  // rests on its knuckles: the forearm stands over them and the palm faces
  // back toward the body. Taken as a palm target, the hand was laid palm
  // down, its wrist bent to the end of its range and the rest of the turn
  // pushed into the forearm, the shoulder and a twisted trunk. The palm's
  // centre sits FIST_PALM_HEIGHT above the surface facing the body, within
  // FIST_CONE; the hand's skin limits keep the knuckles on the surface
  const fists = new Set<Side>();
  for (const side of ['left', 'right'] as const) {
    const t = reaches[`${side}_hand`];
    if (t === undefined || t.point === null || t.normal === null || t.grip !== undefined || t.cone !== undefined || t.figurePart !== undefined || t.selfPart !== null) {
      continue;
    }
    if (handShapeOf(input.dofs, side) !== 'fist') {
      continue;
    }
    const out = t.point.clone().addScaledVector(t.normal, -t.point.dot(t.normal));
    if (out.lengthSq() < 1e-8) {
      continue;
    }
    out.normalize();
    reaches[`${side}_hand`] = { ...t, point: t.point.clone().addScaledVector(t.normal, FIST_PALM_HEIGHT * s), normal: out, cone: FIST_CONE };
    fists.add(side === 'left' ? 'l' : 'r');
  }
  // 1. local rotations from the pose's joint angles; a palm pressed on an
  // outside surface (a table, a wall, the floor) lays its fingers flat on it
  // a hand the body rests on (a plank) lies flat on the floor too
  const dofs = { ...input.dofs };
  for (const side of ['left', 'right'] as const) {
    const t = reaches[`${side}_hand`];
    const supporting = t === undefined && (input.supports?.[`${side}_hand`] ?? 0) > 0;
    if (fists.has(side === 'left' ? 'l' : 'r')) {
      continue;
    }
    if ((t !== undefined && t.point !== null && t.normal !== null) || supporting) {
      for (const [key, v] of handShapeChannels(side, 'flat')) {
        dofs[key] = v;
      }
    }
  }
  setLocalRotations(st, dofs);
  st.fk();
  // the authored pose, before reaches and looks move it (passive tension is
  // charged beyond it)
  const authored = new Map<string, Quaternion>();
  for (const [b, q] of st.L) {
    authored.set(b, q.clone());
  }

  // what carries the body. A pose that sits on a seat stands where there is
  // no seat under it; a reaching hand or foot carries nothing
  const supports = supportsOf(st, input);
  const seatY = input.support?.seatY ?? null;
  if (supports.has('seat') && input.sit === true && seatY === null) {
    supports.delete('seat');
  }
  const reachingFeet: Side[] = [];
  for (const k of ['left', 'right'] as const) {
    if (input.reaches[`${k}_foot`] !== undefined) {
      reachingFeet.push(k === 'left' ? 'l' : 'r');
      supports.delete(`${k}_foot`);
    }
    if (reaches[`${k}_hand`] !== undefined) {
      supports.delete(`${k}_hand`);
    }
  }
  const seated = supports.has('seat') && input.sit === true && seatY !== null;
  // resting: the body rests on something besides its feet (a seat, knees,
  // hands, back or front); otherwise it stands on its feet
  const resting = [...supports].some((p) => p !== 'left_foot' && p !== 'right_foot');
  const surfaceOf = (p: SupportPart): number => (p === 'seat' && seated && seatY !== null ? seatY : floorY);
  const targetY = seated && seatY !== null ? seatY : floorY;
  // the parts the body rests on, besides the feet
  const bodySupports = [...supports].filter((p) => p !== 'left_foot' && p !== 'right_foot');

  // 2. foot reaches (foot on a step, kicking a ball): two-bone IK starts the
  // leg; a standing pose then holds the foot at its target in the refinement
  const footReachAnkle = new Map<Side, Vector3>();
  // feet reaching onto a surface (a step, a post's base): they carry the
  // body like standing feet, so a pose that lifts the other leg stands on
  // the reaching foot instead of being lowered onto the lifted one
  const surfaceFeet: { k: Side; y: number }[] = [];
  for (const k of ['l', 'r'] as const) {
    const t = input.reaches[k === 'l' ? 'left_foot' : 'right_foot'];
    const tgt = t === undefined ? null : resolveReach(st, t);
    if (tgt === null) {
      continue;
    }
    if (tgt.normal !== null && tgt.weight >= 1) {
      surfaceFeet.push({ k, y: tgt.point.y });
    }
    let ankleTarget = tgt.point.clone().add(new Vector3(0, input.rig.ankleHeight[k], 0));
    if (tgt.weight < 1) {
      ankleTarget = st.posOf(`${k}_foot`).clone().lerp(ankleTarget, tgt.weight);
    }
    footReachAnkle.set(k, ankleTarget.clone());
    const sg = k === 'l' ? 1 : -1;
    const pole = new Vector3(sg * 0.15, 0, 1).applyQuaternion(st.rotOf('hips'));
    solveTwoBone(st, `${k}_thigh`, `${k}_shin`, `${k}_foot`, ankleTarget, pole, 1, MAX_KNEE);
  }

  // 3. grounding on the support (floor, box top, or seat). Standing feet are
  // measured as they will be planted (declared roll, or sole/toes flat), so
  // a foot the animation points into the floor does not sink the body.
  const freeFeet = (['l', 'r'] as const).filter((k) => !reachingFeet.includes(k));
  const rolls: Partial<Record<Side, number>> = { l: input.dofs['left_foot.roll'], r: input.dofs['right_foot.roll'] };
  const ground = (): void => {
    st.delta.set(0, 0, 0);
    st.fk();
    // how far the body is above where it rests (negative: into it)
    let above: number;
    if (!resting && freeFeet.length + surfaceFeet.length > 0) {
      // a smooth minimum: which foot is lowest changes through a stride, and
      // a plain minimum puts a kink in the body's height there. Feet are
      // measured by their skin, so planted feet start at the height they are
      // solved to: lifting the body inside the refinement instead would
      // stretch a landing leg toward its animated (absolute) height. A foot
      // on a surface counts by its height above that surface
      above = softMin([
        ...freeFeet.map((k) => plantedLowest(st, k, rolls[k]) - floorY),
        ...surfaceFeet.map((f) => footLowest(st, f.k) - f.y),
      ], SOFT_MIN_WIDTH);
    } else if (bodySupports.length > 0) {
      // resting: on the parts that carry the body, each on its own surface
      // (the seat on a chair, the rest on the floor); the feet then rest
      // where they can reach
      above = softMin(bodySupports.map((p) => partLowest(st, p) - surfaceOf(p)), SOFT_MIN_WIDTH);
    } else {
      // nothing to rest on (both feet reaching): the lowest landmark
      above = Math.min(...LANDMARKS.map((d) => st.landmark(d.name)?.pos.y ?? Infinity)) - floorY;
    }
    st.delta.y = -above + input.lift;
    st.fk();
  };
  ground();

  // how firmly a resting foot (seated, kneeling) rests on the floor: by how
  // far above it the pose holds it (over REST_RANGE), so a foot within reach
  // rests on the floor and a foot well above it (a short figure on a chair,
  // anyone on a high ledge) dangles
  const H = input.rig.height;
  const restWeight = (k: Side): number => 1 - smoothstep(REST_RANGE[0] * H, REST_RANGE[1] * H, partLowest(st, k === 'l' ? 'left_foot' : 'right_foot') - floorY);

  // sitting on a seat: feet that rest reach down to the floor first,
  // keeping each knee's direction. The weight is taken before the shift:
  // taken after it, every foot the leg could stretch to reached the floor,
  // and a figure on a high beam stood with straight legs
  const seatedRest = new Map<Side, number>();
  if (seated) {
    for (const k of freeFeet) {
      const w = restWeight(k);
      seatedRest.set(k, w);
      shiftFoot(st, k, w * (floorY - footLowest(st, k)));
    }
  }

  // 4. legs. Each foot stands on the floor, or on a step or box under it
  const footY: Record<Side, number> = { l: floorY, r: floorY };
  for (const k of freeFeet) {
    footY[k] = surfaceUnderFoot(st, k, floorY, input.surfaces ?? []);
  }
  // how firmly each foot rests: a standing foot by how close to its surface
  // it would be when planted (over the plant range); a resting foot by
  // restWeight (on a seat, as taken before its feet reached down). A
  // reaching foot is pinned
  const restOf = (k: Side): number => seatedRest.get(k) ?? restWeight(k);
  const legPin = new Map<Side, number>();
  for (const k of ['l', 'r'] as const) {
    let planted = 0;
    if (freeFeet.includes(k)) {
      planted = resting
        ? restOf(k)
        : 1 - smoothstep(0, PLANT_RANGE, plantedLowest(st, k, rolls[k]) - footY[k]);
    }
    legPin.set(k, reachingFeet.includes(k) ? 1 : planted);
  }
  // legs the animation puts into each other are turned apart first, the
  // swinging or freer leg going around the other (see repairLegOverlap)
  if (input.collisions !== false) {
    repairLegOverlap(st, legPin);
  }
  const restingFeet: SolveOutput['restingFeet'] = [];
  const footGoals: FootGoal[] = [];
  const soles: { k: Side; y: number }[] = [];
  const contacts: ContactGoal[] = [];
  if (resting) {
    // seated, kneeling, lying, a plank: the parts the body rests on are
    // contacts on their surfaces
    for (const p of bodySupports) {
      if (p === 'left_hand' || p === 'right_hand') {
        continue; // a supporting hand is a palm on the floor (below)
      }
      // a seat on a prop rests on that prop's part: the box nearest the
      // figure whose top is the seat height
      let box: Box | undefined;
      if (p === 'seat' && seated && seatY !== null) {
        let best = Infinity;
        for (const b of input.obstacles ?? []) {
          if (Math.abs(b.center.y + b.half.y - seatY) > 0.01) {
            continue;
          }
          const d = boxDistance(new Vector3(0, seatY, 0), b).d;
          if (d < best) {
            best = d;
            box = b;
          }
        }
      }
      contacts.push({ samples: contactSamples(st, p), points: contactPoints(p), y: surfaceOf(p), w: 1, tol: 0.0005, box });
    }
    // each foot rests on the floor where it can reach: a foot on its sole
    // (sitting on a chair, the front foot when kneeling) is planned like a
    // standing foot, level or on its ball; a foot on its instep, toes, heel
    // or side (kneeling, cross-legged, lying) rests its lowest point on the
    // floor, and the solve turns the ankle or bends the knee to put it there
    for (const k of freeFeet) {
      // a foot the pose rests on, beside a body on the floor (a plank's feet,
      // a kneeling figure's feet), is held fully; on a chair a foot rests by
      // its height, so a short figure's feet dangle rather than pulling the
      // body forward off the seat
      const declared = supports.has(k === 'l' ? 'left_foot' : 'right_foot');
      const w = declared && !seated ? 1 : restOf(k);
      const soleDown = new Vector3(0, -1, 0).applyQuaternion(st.rotOf(`${k}_foot`)).y < -0.5;
      if (soleDown) {
        const p = planFoot(st, k, floorY, rolls[k]);
        if (p.toesLocal !== null) {
          st.L.set(`${k}_toes`, p.toesLocal);
        }
        st.setWorld(`${k}_foot`, p.footRot);
        st.fk();
        // a resting foot keeps its height but may slide a little, so a shin
        // beside a table or chair leg moves the foot aside instead of lifting it
        footGoals.push({ k, w, ankle: p.plantedAnkle, rot: p.footRot, tol: REST_FOOT_TOL, tolXZ: REST_FOOT_SLIDE * s });
        soles.push({ k, y: floorY });
      } else {
        const part: SupportPart = k === 'l' ? 'left_foot' : 'right_foot';
        contacts.push({ samples: contactSamples(st, part), points: contactPoints(part), y: floorY, w, tol: REST_FOOT_TOL });
      }
      restingFeet.push({ foot: k, targetY: floorY, weight: w, standing: false });
    }
  } else {
    // standing, walking, running: each foot is planned. The refinement pulls
    // each ankle from the animated position toward the planted one by the
    // plant weight, so a lifted body (a run's flight, a jump) unplants its
    // feet by their height, continuously
    for (const k of freeFeet) {
      const y = footY[k];
      const p = planFoot(st, k, y, rolls[k]);
      if (p.toesLocal !== null) {
        st.L.set(`${k}_toes`, p.toesLocal);
      }
      // turning toward the floor is the ankle's own job: the blended
      // orientation becomes the foot's starting pose, and only a foot that
      // carries weight holds its world orientation with the whole leg (else
      // the turn was spread over the thigh and shin, lifting the foot)
      st.setWorld(`${k}_foot`, p.footRot);
      st.fk();
      footGoals.push({ k, w: p.w, ankle: p.animAnkle.clone().lerp(p.plantedAnkle, p.w), rot: p.footRot });
      soles.push({ k, y });
      restingFeet.push({ foot: k, targetY: footY[k], weight: p.w, standing: true });
    }
  }
  // a reaching foot: on a surface it stands level, centred on the target,
  // its lowest sole point on the surface; elsewhere its ankle holds the
  // target (kicking a ball)
  for (const k of reachingFeet) {
    const t = input.reaches[k === 'l' ? 'left_foot' : 'right_foot'];
    const tgt = t === undefined ? null : resolveReach(st, t);
    const goal = footReachGoal(st, k, tgt, footReachAnkle.get(k));
    if (goal !== null) {
      footGoals.push(goal.goal);
      if (goal.soleY !== null) {
        soles.push({ k, y: goal.soleY });
      }
    }
  }

  // the head turns toward a look target (overriding the head DOFs) before
  // the hands reach: a hand on the chin then starts from where the chin
  // will be, and the refinement holds the gaze while the body moves.
  // Turning the head after the hands moved the chin away from its hand and
  // the face into it
  if (input.look !== null && st.has('head')) {
    const base = st.has('neck') ? (input.rig.bones.get('neck')?.parent ?? 'hips') : (input.rig.bones.get('head')?.parent ?? 'hips');
    // a look far to the side turns the shoulders too (the line of action
    // runs on through the spine): the head takes up to LOOK_HEAD_TURN, the
    // trunk the rest up to its range, shared over the spine
    {
      const eyes0 = st.landmark('eyes')?.pos ?? st.posOf('head');
      const d0 = input.look.clone().sub(eyes0).applyQuaternion(st.rotOf(base).clone().invert());
      const yaw0 = Math.atan2(d0.x, d0.z) / DEG;
      // the eyes take the last LOOK_EYES of the turn (the solve's gaze slack)
      const extra = Math.sign(yaw0) * Math.min(LOOK_TRUNK_TURN, Math.max(0, Math.abs(yaw0) - LOOK_HEAD_TURN - LOOK_EYES));
      const torso = ['spine', 'spine_mid', 'chest'].filter((b) => st.has(b));
      if (Math.abs(extra) > 1e-3 && torso.length > 0) {
        for (const b of torso) {
          st.L.set(b, st.local(b).clone().multiply(rot(AY, extra / torso.length)));
        }
        st.fk();
      }
    }
    const eyes = st.landmark('eyes')?.pos ?? st.posOf('head');
    const dir = input.look.clone().sub(eyes).applyQuaternion(st.rotOf(base).clone().invert());
    const yaw = Math.max(-80, Math.min(80, Math.atan2(dir.x, dir.z) / DEG));
    const pitch = Math.max(-55, Math.min(65, Math.atan2(-dir.y, Math.hypot(dir.x, dir.z)) / DEG));
    setHeadRotations(st, yaw, pitch, 0);
    st.fk();
  }

  // 5. hand reaches, palm placed on the target surface
  for (const k of ['l', 'r'] as const) {
    let t = reaches[k === 'l' ? 'left_hand' : 'right_hand'];
    if (t === undefined) {
      continue;
    }
    const sg = k === 'l' ? 1 : -1;
    const chest = ['chest', 'spine_mid', 'spine', 'hips'].find((b) => st.has(b)) ?? 'hips';
    const palmDef = LANDMARK_BY_NAME.get(k === 'l' ? 'left_hand' : 'right_hand');
    // a hand on another figure (its hand, wrist, shoulder) holds it from
    // whichever side suits the arm: the palm only roughly faces the part
    // (FIGURE_CONE). Pressed square to the part's normal, a hand holding
    // another's hand bent its wrist to the end of its range and lifted the
    // elbow out
    if (t.point !== null && t.normal !== null && t.cone === undefined && t.grip === undefined
      && (t.figurePart !== undefined || (t.point.y > floorY + 0.05 && !(input.obstacles ?? []).some((b) => boxDistance(t?.point as Vector3, b).d < 0.03)))) {
      // a limb (a hand held, a wrist, a forearm) is wrapped from any side
      const limb = isLimbPart(t.figurePart);
      // a landmark can lie inside the other figure's body capsules (a wrist
      // landmark sits on the joint): the hand aims at their surface instead
      const point = t.point.clone();
      let normal = t.normal;
      const caps = (input.others ?? []).filter((c) => c.figure === t?.figure);
      const inside = (p: Vector3): boolean => caps.some((c) => {
        const ab = c.b.clone().sub(c.a);
        const tt = ab.lengthSq() < 1e-12 ? 0 : Math.max(0, Math.min(1, p.clone().sub(c.a).dot(ab) / ab.lengthSq()));
        return p.distanceTo(c.a.clone().addScaledVector(ab, tt)) < c.r;
      });
      // the target moves out of the body's capsules along the part's own
      // normal (a shoulder, a back), or for a limb held in the hand (a wrist,
      // whose landmark sits on the joint) toward this figure, the side the
      // hand comes from: moved straight out from the limb's axis, a target
      // on the axis went to the far side and the reach folded the body over
      // mostly from above or below (limbApproach): a hand coming square at
      // the reacher held another's hand palm to fingertips, the fingers
      // through each other
      const outward = limb || normal === null
        ? new Vector3(0, 1.1, 0).sub(point).setY(0).normalize().multiplyScalar(LIMB_APPROACH_SIDE).add(new Vector3(0, limb ? limbApproach : 1, 0)).normalize()
        : normal.clone();
      for (let step = 0; step < 24 && inside(point); step++) {
        point.addScaledVector(outward, 0.005);
      }
      if (limb) {
        normal = outward;
      }
      for (let pass = 0; pass < 0; pass++) {
        for (const c of input.others ?? []) {
          if (c.figure !== t.figure) {
            continue;
          }
          const ab = c.b.clone().sub(c.a);
          const tt = ab.lengthSq() < 1e-12 ? 0 : Math.max(0, Math.min(1, point.clone().sub(c.a).dot(ab) / ab.lengthSq()));
          const off = point.clone().sub(c.a.clone().addScaledVector(ab, tt));
          const len = off.length();
          if (len < c.r && len > 1e-6) {
            point.addScaledVector(off, (c.r - len) / len);
            // the palm rests on that surface: its outward normal
            normal = off.clone().multiplyScalar(1 / len);
          }
        }
      }
      t = { ...t, point, normal, cone: limb ? FIGURE_LIMB_CONE : FIGURE_CONE };
      reaches[k === 'l' ? 'left_hand' : 'right_hand'] = t;
    }
    // a hand on the knee rests where on the kneecap the arm is most
    // comfortable, from its top to its front (anatomy.ts KNEE_REST_ANGLES)
    if (t.selfPart !== null && /_knee$/.test(t.selfPart) && limbTop(st, t.selfPart) !== null) {
      const keep = [`${k}_upperarm`, `${k}_forearm`, `${k}_hand`].map((b) => [b, st.local(b).clone()] as const);
      let best: { cost: number; angle: number } | null = null;
      for (const angle of KNEE_REST_ANGLES) {
        const top = limbTop(st, t.selfPart, angle);
        if (top === null) {
          continue;
        }
        const c = placeArmOnSurface(st, k, chest, top.pos, top.normal, palmDepth(st, k) + 0.01 * s, perpUnit(top.along, top.normal), null);
        if (best === null || c.cost < best.cost) {
          best = { cost: c.cost, angle };
        }
        for (const [b, q] of keep) {
          st.L.set(b, q.clone());
        }
        st.fk();
      }
      if (best !== null) {
        t = { ...t, restAngle: best.angle };
        reaches[k === 'l' ? 'left_hand' : 'right_hand'] = t;
      }
    }
    // a pole is gripped from its most comfortable side: each side around it
    // is tried with the arm placed by comfort. Pressing the palm on the side
    // nearest the target (the side facing the body) turned it outward,
    // which no forearm turns far enough to do
    if (t.grip !== undefined && palmDef !== undefined) {
      const ua = `${k}_upperarm`;
      const keep = [ua, `${k}_forearm`, `${k}_hand`].map((b) => [b, st.local(b).clone()] as const);
      let best: { cost: number; point: Vector3; normal: Vector3 } | null = null;
      for (let i = 0; i < GRIP_SIDES; i++) {
        const a = (2 * Math.PI * i) / GRIP_SIDES;
        const n = new Vector3(Math.cos(a), 0, Math.sin(a));
        const point = t.grip.center.clone().addScaledVector(n, t.grip.radius);
        const c = placeArmOnSurface(st, k, chest, point, n, palmDepth(st, k) + 0.01 * s, null, null);
        // the forearm must not pass through the pole to grip its far side
        const E = st.posOf(`${k}_forearm`);
        const W = st.posOf(`${k}_hand`);
        const ex = W.x - E.x;
        const ez = W.z - E.z;
        const len2 = ex * ex + ez * ez;
        const tt = len2 < 1e-12 ? 0 : Math.max(0, Math.min(0.85, ((t.grip.center.x - E.x) * ex + (t.grip.center.z - E.z) * ez) / len2));
        const across = Math.hypot(E.x + tt * ex - t.grip.center.x, E.z + tt * ez - t.grip.center.z);
        const foreR = input.rig.capsules.get(`${k}_forearm`)?.radius ?? 0.035 * s;
        const through = Math.max(0, t.grip.radius + foreR - across);
        // the hand closes on the near side of the pole: the wrist stops at
        // the pole rather than passing it to wrap the far side (which reads
        // as hugging the pole)
        const S = st.posOf(`${k}_upperarm`);
        const toPole = new Vector3(t.grip.center.x - S.x, 0, t.grip.center.z - S.z).normalize();
        const past = Math.max(0, (W.x - t.grip.center.x) * toPole.x + (W.z - t.grip.center.z) * toPole.z);
        const cost = c.cost + PAST_RANGE_COST * (through / (0.05 * s)) ** 2 + PAST_RANGE_COST * (past / (0.05 * s)) ** 2;
        if (best === null || cost < best.cost) {
          best = { cost, point, normal: n };
        }
        for (const [b, q] of keep) {
          st.L.set(b, q.clone());
        }
        st.fk();
      }
      if (best !== null) {
        t = { ...t, point: best.point, normal: best.normal, cone: GRIP_CONE };
        reaches[k === 'l' ? 'left_hand' : 'right_hand'] = t;
      }
    }
    // where the joint angles put the hand, for partial (blended) goals
    const fkWrist = st.posOf(`${k}_hand`).clone();
    const fkHand = st.rotOf(`${k}_hand`).clone();
    let choice: ArmChoice | null = null;
    for (let iter = 0; iter < 3; iter++) {
      const tgt = resolveReach(st, t);
      if (tgt === null) {
        break;
      }
      // on another figure the arm is placed for the point alone (the solve
      // keeps the palm within the cone of the part's normal), but the hand
      // starts on the part's outer side: aimed straight from the shoulder at
      // a partner's back, it started inside her body and was pushed out to
      // the front, where it stayed
      let approach: Vector3 | null = null;
      if (t.cone === FIGURE_CONE || t.cone === FIGURE_LIMB_CONE) {
        approach = tgt.normal;
        tgt.normal = null;
      }
      const chestPos = st.posOf(chest);
      const chestInv = st.rotOf(chest).clone().invert();
      const rel = tgt.point.clone().sub(chestPos).applyQuaternion(chestInv);
      let wrist: Vector3;
      if (tgt.normal !== null && palmDef !== undefined) {
        const palmOffset = palmDef.offset(input.rig, `${k}_hand`).applyQuaternion(st.rotOf(`${k}_hand`));
        // start the hand clear of the surface (the palm's measured depth and
        // a centimetre), so the solve presses it down from outside: a hand
        // that starts inside a prop can be pushed out of the wrong side
        wrist = tgt.point.clone().add(tgt.normal.clone().multiplyScalar(palmDepth(st, k) + 0.01 * s)).sub(palmOffset);
      } else {
        // the hand continues the reach: first guess along shoulder -> target,
        // then along the forearm as solved
        const handDir = iter === 0
          ? tgt.point.clone().sub(st.posOf(`${k}_upperarm`)).normalize()
          : new Vector3(0, -1, 0).applyQuaternion(st.rotOf(`${k}_hand`));
        wrist = tgt.point.clone().sub(handDir.multiplyScalar(0.075 * s));
        if (approach !== null && iter === 0) {
          // the hand lies on the part's surface, along it away from the
          // shoulder, the wrist behind the palm
          const along = perpUnit(tgt.point.clone().sub(st.posOf(`${k}_upperarm`)), approach) ?? new Vector3(0, -1, 0);
          wrist = tgt.point.clone().addScaledVector(approach, palmDepth(st, k) + 0.02 * s).addScaledVector(along, -0.07 * s);
        }
      }
      if (tgt.weight < 1) {
        wrist = fkWrist.clone().lerp(wrist, tgt.weight);
      }
      // a target on the far side of the body is approached across the front:
      // the arm's start aims at least a little in front of the chest. Aimed
      // straight at a target behind the far shoulder, it swung round behind
      // the back, where the solve could not bring it out again
      if (sg * rel.x < 0 && rel.z < CROSS_FRONT * s) {
        const fwdChest = new Vector3(0, 0, 1).applyQuaternion(st.rotOf(chest));
        wrist.addScaledVector(fwdChest, CROSS_FRONT * s - rel.z);
      }
      // the elbow's swivel and the hand's direction on the surface: the most
      // comfortable of a set of candidates (docs/natural-pose-design.md)
      // which way the fingers rest: along the figure's own limb toward its
      // end, else continuing the reach from the shoulder
      let prefer: Vector3 | null = null;
      if (tgt.normal !== null) {
        const top = t.selfPart !== null ? limbTop(st, t.selfPart) : null;
        const along = top !== null ? top.along.clone() : tgt.point.clone().sub(st.posOf(`${k}_upperarm`));
        prefer = perpUnit(along, tgt.normal);
      }
      if (tgt.normal !== null && tgt.weight >= 1) {
        choice = placeArmOnSurface(st, k, chest, tgt.point, tgt.normal, palmDepth(st, k) + 0.01 * s, prefer, choice);
      } else {
        choice = placeArm(st, k, chest, wrist, tgt.normal, prefer, choice);
      }
      // the shoulder girdle follows the placed arm; the next pass places
      // the arm again from the moved shoulder
      shoulderRhythm(st, k);
      st.fk();
      if (tgt.weight < 1) {
        st.setWorld(`${k}_hand`, fkHand.clone().slerp(st.rotOf(`${k}_hand`), tgt.weight));
        st.fk();
      }
    }
  }

  // 6. one full-body refinement: planted feet, soles, hand reaches, joint
  // limits, self-collision and obstacles, against the pose so far as prior
  const hands: HandGoal[] = [];
  const exempt = new Set<string>();
  const fingers: Side[] = [];
  for (const k of ['l', 'r'] as const) {
    const t = reaches[k === 'l' ? 'left_hand' : 'right_hand'];
    if (t === undefined) {
      continue;
    }
    // a reaching hand rests on its target on purpose (a hand on the chin)
    exempt.add(`${k}_hand`);
    const goal = handGoal(k, t);
    if (goal !== null) {
      hands.push(goal);
      // a reaching hand moves its fingers, within their range, to lie on a
      // surface or keep out of one (a table, or the face under a hand on the
      // chin)
      fingers.push(k);
    }
  }
  // a hand the body rests on (a plank) is a palm flat on the floor below it
  for (const k of ['l', 'r'] as const) {
    const part: SupportPart = k === 'l' ? 'left_hand' : 'right_hand';
    const palm = st.landmark(part)?.pos;
    if (!supports.has(part) || palm === undefined) {
      continue;
    }
    hands.push({ k, point: new Vector3(palm.x, floorY, palm.z), parts: [], normal: new Vector3(0, 1, 0) });
    fingers.push(k);
  }
  const start = savePose(st);
  const spec: RefineSpec = {
    legs: true,
    feet: footGoals,
    soles,
    hands,
    fingers,
    legCollisions: input.collisions !== false,
    armCollisions: input.collisions !== false,
    exempt,
    obstacles: input.obstacles ?? [],
    others: input.others,
    // each hand keeps out of the figure its own reach is on
    handFigures: { l: reaches.left_hand?.figure, r: reaches.right_hand?.figure },
    floorY,
    groundY: input.support?.groundY ?? 0,
    contacts,
    authored,
    // a body resting on the floor keeps its skin above it, feet included
    // (landmarks for a mesh without skin samples, where a foot with its own
    // contact is left out)
    landmarksAbove: resting && !seated ? floorY : null,
    look: input.look,
    gait: input.gait === true || input.touching === true,
    iterations: resting ? RESTING_ITERATIONS : undefined,
    landmarksAboveSkip: new Set(restingFeet.filter((f) => f.weight > 0).flatMap((f) => {
      const side = f.foot === 'l' ? 'left' : 'right';
      return [...contactPoints(f.foot === 'l' ? 'left_foot' : 'right_foot'), `${side}_foot`, `${side}_ankle`];
    })),
  };
  // first without passive tension: from the start, strong tension rows
  // steered a reach into turning its palm away (a minimum it could not
  // leave); the tension pass below starts from this solve's contacts
  spec.tensionWeight = 0;
  refineFullBody(st, spec);
  if (resting && supports.has('seat')) {
    // a sitting body is solved a second time with its pelvis's roll held,
    // and keeps whichever solve ends better under the same weights: from a
    // pelvis sunk into the seat, the solve could settle rolled onto one hip
    // with a foot off the floor, while a body reaching far to the side does
    // roll its pelvis
    const plain = { state: savePose(st), objective: refineStats.objective, stats: { ...refineStats } };
    restorePose(st, start);
    refineFullBody(st, { ...spec, holdRoll: true });
    if (refineStats.objective > plain.objective) {
      restorePose(st, plain.state);
      Object.assign(refineStats, plain.stats);
    }
  }
  if (input.gait !== true) {
    // then with it, from that solve: the joints the solve pushed toward the
    // ends of their ranges hand motion to joints with slack, the contacts
    // held. The prior now pulls toward the first solve (its own start).
    // Not for a gait: its cycle is authored and reaches nothing, and the
    // pass only roughened its knee (worst bump 1.2 to 2.2 degrees)
    refineFullBody(st, { ...spec, tensionWeight: undefined });
  }

  const quats = new Map<string, Quaternion>();
  for (const name of input.rig.order) {
    const b = input.rig.bones.get(name);
    if (b === undefined) {
      continue;
    }
    quats.set(name, st.rotOf(name).clone().multiply(b.C).multiply(b.restQuat));
  }
  const landmarks = new Map<string, Landmark>();
  for (const def of LANDMARKS) {
    const lm = st.landmark(def.name);
    if (lm !== undefined) {
      landmarks.set(def.name, lm);
    }
  }

  // tell the caller which skin should rest on which height, for exact contact
  let contact: SolveOutput['contact'] = null;
  if (input.lift === 0) {
    const free = (['l', 'r'] as const).filter((k) => !reachingFeet.includes(k));
    if (!resting && free.length > 0 && !restingFeet.some((f) => f.weight > 0)) {
      contact = { sets: free.map((k): ContactSet => `${k}_foot`), targetY };
    } else if (seated) {
      contact = { sets: ['seat'], targetY };
    } else if (resting) {
      // sitting on the floor, kneeling, lying, a plank: the skin of the parts
      // the body rests on (a plank's hands, not its chest); resting feet are
      // corrected per foot (restingFeet)
      const sets = new Set<ContactSet>();
      for (const p of bodySupports) {
        sets.add(p === 'seat' ? 'seat' : p === 'left_hand' ? 'l_hand' : p === 'right_hand' ? 'r_hand' : 'body');
      }
      contact = { sets: [...sets], targetY };
    }
  }
  // the reaches as solved: a grip's side and a knee's rest point are chosen above
  return { quats, hipsDelta: st.delta.clone(), landmarks, joints: new Map(st.P), contact, restingFeet, reaches };
}
