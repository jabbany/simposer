// Full-body refinement: one damped least-squares solve over the pelvis,
// spine, arms and legs (and the fingers of a hand that touches something),
// in place of a chain of analytic stages.
//
// Each goal is a residual: a planted foot at its target, soles above their
// surface, a palm on its target, hinges and joints within their anatomical
// ranges, limbs apart, the gaze held, a standing body balanced over its
// feet. The skin keeps out of props, the ground and the body a hand holds
// through contact limits (augmented Lagrangian rows per skin sample). A
// pose prior keeps every joint near the pose it starts from (the authored
// pose, or the arm placement that starts a reach); each variable is scaled
// by how far its joint may move for the cost of one unit. Passive tension
// (a joint stiffening toward the ends of its range) charges strain added
// beyond the authored pose. One-sided goals use a hinge that is zero when
// satisfied and continuous with its slope.
//
// The solve is Gauss-Newton with Marquardt damping from the prior, a set
// number of steps (fewer once a step barely helps, more while skin is still
// inside a shape). Near a straight knee the damping and the prior make the
// knee expensive to move, so the pelvis and the other joints take up the
// difference (what soft IK does for two-bone IK). Unreal's Full Body IK and
// Final IK's FullBodyBipedIK also solve all effectors together with
// per-bone stiffness; the cost form follows robotics IK (posture task plus
// weighted goals, as in mink or pink). docs/posing-and-contact.md describes
// the goals and their weights.
//
// Jacobians are analytic. Each iteration changes a bone's local rotation on
// the right, L <- L * exp(d), which turns the bone and everything below it
// about the world axis R(b) * e through the bone's joint o: a point p below
// it moves by a x (p - o), a direction n by a x n.

import { Quaternion, Vector3 } from 'three';
import { PoseState } from './poseState.ts';
import { HINGE_NEUTRAL_DEG, hingeShares, hipExcess, hipShares, limbTop, neckExcess, neckShares, shoulderExcess, shoulderShares, tension, trunkExcess, trunkShares, wristExcess, wristShares } from './anatomy.ts';
import type { Side } from './poseState.ts';
import { COLLISION_MARGIN, capsuleOf, closestSegments, collisionPairs, overlapOf, restOverlaps } from './collision.ts';
import { LANDMARKS } from './landmarks.ts';
import type { ContactSet } from './rigData.ts';

const DEG = Math.PI / 180;
const AX = new Vector3(1, 0, 0);
const AY = new Vector3(0, 1, 0);
const AZ = new Vector3(0, 0, 1);
const AXES = [AX, AY, AZ];

/** anatomical bend limits (degrees), as in solve.ts */
export const MAX_ELBOW = 148;
export const MAX_KNEE = 152;
const MIN_HINGE = 2;
/** a knuckle bends from slightly back to past a right angle (degrees) */
const MIN_KNUCKLE = -15;
const MAX_KNUCKLE = 95;
/** largest turn of the thumb's base away from its posed angle (degrees) */
const MAX_THUMB_TURN = 35;
/** largest turn of the thumb's middle joint away from its posed angle (degrees) */
const MAX_THUMB_MID_TURN = 30;

/** An oriented box in character space: centre, half sizes, turn about +Y (radians). */
export interface Box {
  center: Vector3;
  half: Vector3;
  yaw: number;
}

/** Signed distance from p to a box (negative inside) and its gradient. */
export function boxDistance(p: Vector3, b: Box): { d: number; grad: Vector3 } {
  const c = Math.cos(b.yaw);
  const s = Math.sin(b.yaw);
  const dx = p.x - b.center.x;
  const dz = p.z - b.center.z;
  // into the box frame: turn by -yaw about +Y
  const lx = c * dx - s * dz;
  const ly = p.y - b.center.y;
  const lz = s * dx + c * dz;
  const qx = Math.abs(lx) - b.half.x;
  const qy = Math.abs(ly) - b.half.y;
  const qz = Math.abs(lz) - b.half.z;
  const g = new Vector3();
  let d: number;
  if (qx > 0 || qy > 0 || qz > 0) {
    const ox = Math.max(qx, 0);
    const oy = Math.max(qy, 0);
    const oz = Math.max(qz, 0);
    d = Math.hypot(ox, oy, oz);
    g.set(Math.sign(lx) * ox, Math.sign(ly) * oy, Math.sign(lz) * oz).multiplyScalar(1 / Math.max(d, 1e-9));
  } else if (qx >= qy && qx >= qz) {
    d = qx;
    g.set(Math.sign(lx) || 1, 0, 0);
  } else if (qy >= qz) {
    d = qy;
    g.set(0, Math.sign(ly) || 1, 0);
  } else {
    d = qz;
    g.set(0, 0, Math.sign(lz) || 1);
  }
  // back to character space: turn by +yaw
  return { d, grad: new Vector3(c * g.x + s * g.z, g.y, -s * g.x + c * g.z) };
}

/** A planted foot: ankle position and world orientation, pulled with weight w. */
export interface FootGoal {
  k: Side;
  w: number;
  ankle: Vector3;
  rot: Quaternion;
  /**
   * acceptable ankle error at full weight (meters; default 0.5 mm). A foot
   * resting beside a seated or kneeling body is held more loosely than the
   * parts the body rests on, so a foot that cannot reach the floor does not
   * lift the seat
   */
  tol?: number;
  /** acceptable sideways error (m), default tol: a resting foot slides rather than lifts */
  tolXZ?: number;
}

/**
 * A body part resting on a surface: the lowest of its points (a smooth
 * minimum) at height y, pulled with weight w, acceptable error tol (meters).
 */
export interface ContactGoal {
  /** skin samples (RigData.skin) of the part; when there are none, its landmarks */
  samples: number[];
  points: string[];
  y: number;
  w: number;
  tol: number;
  /**
   * the prop part the part rests on (a seat), if known: the contact is then
   * the skin's distance to that box, not its height, so a seat hanging past
   * the front edge is pulled back onto it
   */
  box?: Box;
}

/** A palm placed on a point outside the body or on landmarks of this body. */
export interface HandGoal {
  k: Side;
  /** a fixed point, or null for landmarks of this body */
  point: Vector3 | null;
  /** landmarks of this body and their weights (summing to 1) */
  parts: { part: string; weight: number }[];
  /** outward normal of an outside surface; landmarks bring their own */
  normal: Vector3 | null;
  /** how far (degrees) the palm may tilt from the normal (a grip); a palm on the body uses PALM_CONE */
  cone?: number;
  /** where on a kneecap the palm rests (anatomy.ts limbTop) */
  restAngle?: number;
}

export interface RefineSpec {
  /** the pelvis (position and turn) and the legs take part: standing and gaits */
  legs: boolean;
  feet: FootGoal[];
  /** sole points that must stay above a height */
  soles: { k: Side; y: number }[];
  hands: HandGoal[];
  /** hands whose thumb and first finger joints take part (touching the environment) */
  fingers: Side[];
  legCollisions: boolean;
  armCollisions: boolean;
  /** shapes left out of self-collision (a reaching hand rests on the body on purpose) */
  exempt: Set<string>;
  /** boxes the arms and hands stay out of */
  obstacles: Box[];
  /** other figures' bodies as capsules (character space) */
  others?: { a: Vector3; b: Vector3; r: number; figure: string }[];
  /** the figure each hand reaches, whose body that hand keeps out of */
  handFigures?: Partial<Record<Side, string | undefined>>;
  /** the floor, which the arms and hands also stay above */
  floorY: number;
  /** the ground plane (character space): no skin goes below it */
  groundY: number;
  /** body parts resting on a surface (a seat, knees, the back) */
  contacts: ContactGoal[];
  /**
   * the authored pose's local rotations (before reaches and looks): passive
   * tension is charged beyond theirs, so strain the solver itself put in
   * the start (an arm placed for a reach, a head turned to a look) is paid
   * for too. Missing: the start pose
   */
  authored?: Map<string, Quaternion>;
  /** weight of the passive tension rows (default W.tension; 0: none) */
  tensionWeight?: number;
  /**
   * the pelvis's roll is held stiff (ROLL_HOLD) through the solve. A sitting
   * body solved from a pelvis sunk into its seat could settle rolled onto
   * one hip, a worse minimum than the level one
   */
  holdRoll?: boolean;
  /**
   * the skin (every skin sample of the body, seat, hands and feet; every
   * landmark for a rig without skin samples) stays above this height (a
   * body resting on the floor), or null
   */
  landmarksAbove: number | null;
  /**
   * landmarks left out of that rule on a rig without skin samples: the
   * points of a foot with a contact goal of its own (a shoe's toe landmark
   * can lie outside the shoe)
   */
  landmarksAboveSkip: Set<string>;
  /**
   * a point the eyes look at (character space), or null: the neck and head
   * then take part, holding the gaze while the rest of the body moves, so a
   * hand on the chin follows the head to where it ends up
   */
  look: Vector3 | null;
  /** an instant of a gait: the body is moving, so it is not balanced where it stands */
  gait?: boolean;
  /** Gauss-Newton steps (fixed; default ITERATIONS) */
  iterations?: number;
}

/** Width (meters) of the smooth minimum over a contact's points. */
const CONTACT_SOFT_MIN = 0.001;

/** Skin regions a body resting on the floor keeps above it. */
const FLOOR_REGIONS: readonly ContactSet[] = ['body', 'seat', 'l_hand', 'r_hand', 'l_foot', 'r_foot'];
/**
 * Slack (fraction of a 1.75 m height) on a floor group's reach: a sample
 * blended with a neighbouring bone moves off its main bone's joint distance
 * as that joint bends.
 */
const FLOOR_GROUP_MARGIN = 0.1;

// -------------------------------------------------------------- contact limits
// Skin stays out of the scene's shapes (prop boxes, the ground, other
// figures' bodies) through augmented Lagrangian rows, one per skin sample
// near a shape: sqrt(rho) * hinge(g + lambda / rho) with g the sample's
// overlap, the multiplier lambda growing by the remaining overlap every few
// steps. A per-step QP with one inequality row per bone group was the
// alternative tried; docs/environment-contact-design.md ("Prototype
// results") compares the two.
/** Smallest allowed distance of skin to a scene shape (m): touching allowed. */
const D_MIN = -0.0002;
/** Largest step per variable: radians for rotations, metres (times scale) for the pelvis. */
const MAX_STEP_ROT = 0.6;
const MAX_STEP_POS = 0.15;
/** Augmented Lagrangian: penalty weight (as a contact) and how often multipliers update. */
const AL_RHO = 1 / 0.0005 ** 2;
const AL_EVERY = 3;
/** Largest multiplier, as the overlap (m) it stands for. */
const AL_MAX_SHIFT = 0.05;
/**
 * Soft tissue that compresses against what it rests on (a chair's front
 * edge under the thighs): skin moving mostly with these bones may sink this
 * deep (share of 1.75 m) without being pushed out. Lifting the thighs off a
 * chair edge lifted the feet off the floor instead.
 */
const SOFT_BONES = new Set(['hips', 'l_thigh', 'r_thigh']);
const SOFT_DEPTH = 0.012;
/**
 * Depth a thigh or buttock may sink into the seat it sits on, as a fraction
 * of the thigh's radius (measured from the mesh): a thigh draped over a
 * high seat's front edge compresses there. With 12 mm the edge lifted the
 * knees of dangling legs 13 to 16 cm on a beam, thick thighs most.
 */
const SEAT_SOFT_FRACTION = 0.4;
/** How far in from a seat's edges (share of 1.75 m) the point under the pelvis stays. */
const SEAT_MARGIN = 0.05;
/** How far (degrees) the upper arm may point behind the chest's plane. */
const SHOULDER_BACK = 60;
/** Weight of the shoulder range, as its tolerated error (radians). */
const SHOULDER_TOL = 0.002;
/** Reach error (share of 1.75 m) beyond which a reach pulls no harder (Huber). */
const REACH_ROBUST = 0.12;
/** Halvings of a step before the damping is raised instead. */
const LINE_SEARCH_HALVINGS = 4;
/**
 * Extra steps when skin is still inside a shape after the planned ones. The
 * solve time matters little (a scene is solved once, then viewed), so the
 * multipliers get room to converge: at 6 a kneeling shin stayed 6 mm in the
 * floor.
 */
const POLISH_STEPS = 20;
/** Relative cost decrease below which the solve stops early. */
const CONVERGED = 1e-3;
/** Width (m) of the softmax that spreads a row's direction over its closest samples. */
const ROW_SHARE_WIDTH = 0.002;

/** A scene shape the skin stays out of: a prop box, the ground plane or another figure's body capsule. */
type Shape = { kind: 'box'; box: Box; c: number; s: number } | { kind: 'plane'; y: number } | { kind: 'capsule'; a: Vector3; b: Vector3; r: number; figure: string };

/** Closest point to p on the segment a-b. */
function segmentPoint(p: Vector3, a: Vector3, b: Vector3): Vector3 {
  const ab = new Vector3().subVectors(b, a);
  const len2 = ab.lengthSq();
  const t = len2 < 1e-12 ? 0 : Math.max(0, Math.min(1, new Vector3().subVectors(p, a).dot(ab) / len2));
  return a.clone().addScaledVector(ab, t);
}

function shapeDistance(sh: Shape, p: Vector3): { d: number; grad: Vector3 } {
  if (sh.kind === 'plane') {
    return { d: p.y - sh.y, grad: AY };
  }
  if (sh.kind === 'capsule') {
    const v = p.clone().sub(segmentPoint(p, sh.a, sh.b));
    const len = v.length();
    return { d: len - sh.r, grad: len < 1e-9 ? AY.clone() : v.multiplyScalar(1 / len) };
  }
  return boxDistance(p, sh.box);
}

/**
 * Signed distance of a skin sample with a known way out. Outside a box it is
 * the exact distance. Inside, it is the depth below the face that looks
 * toward `ref` (the centre of the sample's bone group, which lies outside):
 * a thin box (a chair seat, a table top) would otherwise push a sample past
 * its middle out through the far side, against its neighbours.
 */
function sidedDistance(sh: Shape, p: Vector3, ref: Vector3): { d: number; grad: Vector3 } {
  const q = shapeDistance(sh, p);
  if (q.d >= 0 || sh.kind !== 'box') {
    return q;
  }
  const r = shapeDistance(sh, ref);
  if (r.d <= 0 || sh.kind !== 'box') {
    return q;
  }
  // the separating plane of the box along the direction to ref
  const b = sh.box;
  const n = r.grad;
  const c = Math.cos(b.yaw);
  const s = Math.sin(b.yaw);
  const ax = new Vector3(c, 0, -s);
  const az = new Vector3(s, 0, c);
  const support = Math.abs(n.dot(ax)) * b.half.x + Math.abs(n.y) * b.half.y + Math.abs(n.dot(az)) * b.half.z;
  return { d: n.dot(new Vector3().subVectors(p, b.center)) - support, grad: n };
}

const palmDepthCache = new WeakMap<object, Map<Side, number>>();

/**
 * How far the palm's skin lies beyond the palm landmark along the palm's
 * normal, measured on the hand's skin samples in the zero pose (within 3 cm
 * of the landmark sideways): the thickness the reach target leaves between
 * the landmark and a surface.
 */
export function palmDepth(st: PoseState, k: Side): number {
  let cache = palmDepthCache.get(st.rig);
  if (cache === undefined) {
    cache = new Map();
    palmDepthCache.set(st.rig, cache);
  }
  const hit = cache.get(k);
  if (hit !== undefined) {
    return hit;
  }
  const zero = new PoseState(st.rig);
  zero.fk();
  const side = k === 'l' ? 'left' : 'right';
  const palm = zero.landmark(`${side}_hand`);
  let depth = 0.012 * (st.rig.height / 1.75);
  if (palm !== undefined && palm.normal !== null) {
    const nrm = palm.normal;
    let best = -Infinity;
    for (const i of st.rig.skin.regions.get(`${k}_hand`) ?? []) {
      const rel = zero.skinPoint(i).sub(palm.pos);
      const along = rel.dot(nrm);
      const lateral = rel.clone().addScaledVector(nrm, -along).length();
      if (lateral < 0.03 * (st.rig.height / 1.75)) {
        best = Math.max(best, along);
      }
    }
    if (Number.isFinite(best) && best > 0) {
      depth = best;
    }
  }
  cache.set(k, depth);
  return depth;
}

/** Signed distance only (no allocation), for culling. */
function shapeDistanceOnly(sh: Shape, p: Vector3): number {
  if (sh.kind === 'plane') {
    return p.y - sh.y;
  }
  if (sh.kind === 'capsule') {
    return p.distanceTo(segmentPoint(p, sh.a, sh.b)) - sh.r;
  }
  const b = sh.box;
  const c = sh.c;
  const s = sh.s;
  const dx = p.x - b.center.x;
  const dz = p.z - b.center.z;
  const qx = Math.abs(c * dx - s * dz) - b.half.x;
  const qy = Math.abs(p.y - b.center.y) - b.half.y;
  const qz = Math.abs(s * dx + c * dz) - b.half.z;
  if (qx > 0 || qy > 0 || qz > 0) {
    return Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0));
  }
  return Math.max(qx, qy, qz);
}

/** Cholesky factor L (lower, row major) of symmetric positive definite A, or null. */
function cholesky(A: Float64Array, n: number): Float64Array | null {
  const L = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let s = A[i * n + j] ?? 0;
      for (let k = 0; k < j; k++) {
        s -= (L[i * n + k] ?? 0) * (L[j * n + k] ?? 0);
      }
      if (i === j) {
        if (s <= 0) {
          return null;
        }
        L[i * n + i] = Math.sqrt(s);
      } else {
        L[i * n + j] = s / (L[j * n + j] ?? 1);
      }
    }
  }
  return L;
}

function cholSolve(L: Float64Array, b: Float64Array, n: number): Float64Array {
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = b[i] ?? 0;
    for (let k = 0; k < i; k++) {
      s -= (L[i * n + k] ?? 0) * (y[k] ?? 0);
    }
    y[i] = s / (L[i * n + i] ?? 1);
  }
  const x = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let s = y[i] ?? 0;
    for (let k = i + 1; k < n; k++) {
      s -= (L[k * n + i] ?? 0) * (x[k] ?? 0);
    }
    x[i] = s / (L[i * n + i] ?? 1);
  }
  return x;
}

/** Weights, as 1 / (acceptable error)^2: a residual of that size costs one prior unit. */
const W = {
  contact: 1 / 0.0005 ** 2,
  footTurn: 1 / (1 * DEG) ** 2,
  gaze: 1 / (2 * DEG) ** 2,
  sole: 1 / 0.0005 ** 2,
  reach: 1 / 0.001 ** 2,
  palmTurn: 1 / (3 * DEG) ** 2,
  collision: 1 / 0.001 ** 2,
  obstacle: 1 / 0.001 ** 2,
  limit: 1 / (0.5 * DEG) ** 2,
  range: 1 / (1 * DEG) ** 2,
  balance: 1 / 0.005 ** 2,
  smooth: 1 / (12 * DEG) ** 2,
  // a joint taken from slack to the end of its range costs half this many
  // prior units (the cost is half the squared residual). Over the test
  // scenes 120 left the fewest joints pushed near their ends (20 and 60
  // still left a third of them; 200 began trading contacts for it)
  tension: 120,
};

/**
 * Neighbouring joints whose turns are kept alike (a smooth spine). Not neck
 * and head: the pose splits a head turn between them unevenly on purpose.
 */
const SMOOTH_PAIRS: [string, string][] = [['spine', 'spine_mid'], ['spine_mid', 'chest']];

/** Segment mass fractions and centre positions along the segment (Winter, 2009). */
const MASS_SEGMENTS: { from: string; to: string; mass: number; at: number }[] = [
  { from: 'head', to: 'head_end', mass: 0.081, at: 0.5 },
  { from: 'hips', to: 'neck', mass: 0.497, at: 0.5 },
  ...(['l', 'r'] as const).flatMap((k) => [
    { from: `${k}_upperarm`, to: `${k}_forearm`, mass: 0.028, at: 0.436 },
    { from: `${k}_forearm`, to: `${k}_hand`, mass: 0.016, at: 0.43 },
    { from: `${k}_hand`, to: `${k}_hand_end`, mass: 0.006, at: 0.5 },
    { from: `${k}_thigh`, to: `${k}_shin`, mass: 0.1, at: 0.433 },
    { from: `${k}_shin`, to: `${k}_foot`, mass: 0.0465, at: 0.433 },
    { from: `${k}_foot`, to: `${k}_toes_end`, mass: 0.0145, at: 0.5 },
  ]),
];
/** How far (share of 1.75 m) inside the soles' hull a standing body keeps its centre of mass. */
const BALANCE_MARGIN = 0.01;

function convexHull2(points: [number, number][]): [number, number][] {
  const p = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) {
    return p;
  }
  const cross = (o: [number, number], a: [number, number], b: [number, number]): number => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const build = (list: [number, number][]): [number, number][] => {
    const h: [number, number][] = [];
    for (const q of list) {
      while (h.length >= 2 && cross(h[h.length - 2] ?? q, h[h.length - 1] ?? q, q) <= 0) {
        h.pop();
      }
      h.push(q);
    }
    h.pop();
    return h;
  };
  return [...build(p), ...build([...p].reverse())];
}

/**
 * Signed distance from (x, z) to a counterclockwise convex polygon (negative
 * inside), and the unit direction in which it grows.
 */
function nearestOnHull(x: number, z: number, hull: [number, number][]): { d: number; ox: number; oz: number } {
  let best = { dist: Infinity, nx: 0, nz: 0 };
  let inside = hull.length >= 3;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i] ?? [0, 0];
    const b = hull[(i + 1) % hull.length] ?? [0, 0];
    const ex = b[0] - a[0];
    const ez = b[1] - a[1];
    const len2 = ex * ex + ez * ez;
    const t = len2 < 1e-12 ? 0 : Math.max(0, Math.min(1, ((x - a[0]) * ex + (z - a[1]) * ez) / len2));
    const nx = a[0] + t * ex;
    const nz = a[1] + t * ez;
    const dist = Math.hypot(x - nx, z - nz);
    if (dist < best.dist) {
      best = { dist, nx, nz };
    }
    if (ex * (z - a[1]) - ez * (x - a[0]) < 0) {
      inside = false;
    }
  }
  const len = Math.max(1e-9, best.dist);
  const ox = (x - best.nx) / len;
  const oz = (z - best.nz) / len;
  // inside, the distance grows toward the nearest edge's point: away from it
  return inside ? { d: -best.dist, ox: -ox, oz: -oz } : { d: best.dist, ox, oz };
}

/** How far (degrees) the face may point from a look target: the eyes turn the rest. */
const GAZE_SLACK = 20;
/** Depth (share of 1.75 m) a hand may press into another figure's skin. */
const FIGURE_SOFT = 0.008;
/** Largest multiplier shift (meters) for a hand against another figure (props: AL_MAX_SHIFT). */
const FIGURE_MAX_SHIFT = 0.01;
/**
 * Bones of the hands (skin groups that keep out of other figures). Not the
 * forearms: an arm reaching round a partner whose body the scene overlaps
 * (a dip) could not get its hand to the far side.
 */
const HAND_GROUP = /^[lr]_(hand|thumb|index|middle|ring|pinky)/;
/** How far (degrees) a resting palm's fingers may point from the way it rests. */
const FINGERS_BACK = 100;
/** How far (degrees) a palm resting on the body may tilt from the part's normal. */
const PALM_CONE = 30;

/** Turn (radians) for the numerical derivatives of the anatomical ranges. */
const RANGE_FD = 1e-4;

/** A joint's anatomical ranges: its free bones, a reading of its excesses, and what its pose already uses. */
interface RangeJoint {
  bones: string[];
  read: (L: (b: string) => Quaternion) => number[];
  allow: number[];
}

interface TensionJoint {
  bones: string[];
  /** shares of the range in use, one per direction */
  read: (L: (b: string) => Quaternion) => number[];
  /** the tension of each direction at the start */
  base: number[];
}

/**
 * Passive tension of the muscles and tendons a joint stretches (Riener and
 * Edrich's double exponential: slack through the middle of the range,
 * steeply stiffer toward its ends), here sinh(k u) / sinh(k) of the share u
 * of the range in use. The solve pays only for tension it adds beyond the
 * start pose's (the author's pose is not pulled toward a neutral), so a
 * reach is taken up by joints with slack left rather than by one joint
 * pushed toward the end of its range.
 */
const TENSION_K = 3;

/** Pose prior: the change (radians) that costs one unit, per bone kind. */
const PRIOR: Record<string, number> = {
  hips: 6 * DEG,
  spine: 8 * DEG,
  spine_mid: 8 * DEG,
  chest: 8 * DEG,
  upperarm: 20 * DEG,
  forearm: 20 * DEG,
  hand: 15 * DEG,
  thigh: 8 * DEG,
  shin: 8 * DEG,
  foot: 12 * DEG,
  finger: 25 * DEG,
  neck: 15 * DEG,
  head: 15 * DEG,
};
/** Pelvis roll (degrees per prior unit) while the roll is held (RefineSpec.holdRoll). */
const ROLL_HOLD = 0.5;
/** Pelvis translation that costs one unit (meters). */
const PRIOR_PELVIS = new Vector3(0.03, 0.02, 0.03);

/** Width of the quadratic start of the one-sided penalties (meters, radians). */
const HINGE_M = 0.0001;
const HINGE_RAD = 0.1 * DEG;

/**
 * Gauss-Newton steps. A fixed count from a fixed start is a smooth function
 * of the input; stopping on a tolerance makes the count, and so the result,
 * jump between neighbouring phases. Near a straight knee the last steps only
 * trade pelvis position against knee bend by fractions of a millimetre.
 */
const ITERATIONS = 8;
/**
 * Steps for a body resting on the floor or a seat: a kneeling figure's back
 * foot can start ten centimetres into the floor, further from its solution
 * than any moment of a gait. Resting poses are static, so the larger count
 * costs no smoothness.
 */
export const RESTING_ITERATIONS = 20;
const DAMPING = 1e-3;

/** One-sided penalty: 0 for x <= 0, x^2 / (2 tau) up to tau, then x - tau / 2. */
function hinge(x: number, tau: number): number {
  if (x <= 0) {
    return 0;
  }
  return x < tau ? (x * x) / (2 * tau) : x - tau / 2;
}

function hingeSlope(x: number, tau: number): number {
  if (x <= 0) {
    return 0;
  }
  return x < tau ? x / tau : 1;
}

function expmap(v: Vector3): Quaternion {
  const a = v.length();
  if (a < 1e-12) {
    return new Quaternion(v.x / 2, v.y / 2, v.z / 2, 1).normalize();
  }
  const s = Math.sin(a / 2) / a;
  return new Quaternion(v.x * s, v.y * s, v.z * s, Math.cos(a / 2));
}

/** Rotation vector (axis times angle) of q, the shorter way round. */
function rotvec(q: Quaternion): Vector3 {
  let { x, y, z, w } = q;
  if (w < 0) {
    x = -x;
    y = -y;
    z = -z;
    w = -w;
  }
  const s = Math.hypot(x, y, z);
  if (s < 1e-12) {
    return new Vector3(2 * x, 2 * y, 2 * z);
  }
  return new Vector3(x, y, z).multiplyScalar((2 * Math.atan2(s, w)) / s);
}

/**
 * Inverse of the SO(3) right (sign +1) or left (sign -1) Jacobian of phi,
 * applied to x: x + sign / 2 phi x x + c phi x (phi x x).
 */
function jacobianInverse(phi: Vector3, x: Vector3, sign: 1 | -1): Vector3 {
  const t = phi.length();
  const c = t < 1e-4 ? 1 / 12 : 1 / (t * t) - (1 + Math.cos(t)) / (2 * t * Math.sin(t));
  const px = new Vector3().crossVectors(phi, x);
  const ppx = new Vector3().crossVectors(phi, px);
  return x.clone().addScaledVector(px, sign * 0.5).addScaledVector(ppx, c);
}

interface Dof {
  bone: string;
  /** hinge axis in the bone's frame, or null for a free rotation */
  hinge: Vector3 | null;
  /** radians per prior unit */
  scale: number;
  /** radians per prior unit about each local axis while the pelvis's roll is held (RefineSpec.holdRoll), else null */
  heldScale: Vector3 | null;
  /** local rotation at the start (the prior centre) */
  base: Quaternion;
  /** accumulated change: rotation vector, or hinge angle in v.x */
  v: Vector3;
  /** first column */
  col: number;
  /**
   * range of a hinge's bend (radians): bend = bend0 + sign * v.x, where
   * bend0 is the bend at the start and sign says which way bends positive
   */
  range: { sign: number; bend0: number; min: number; max: number } | null;
  /** largest turn away from the start for a free rotation (radians), or null */
  maxTurn: number | null;
}

/** Range of a hinge DOF, in degrees, and which way of turning about its axis bends it. */
interface HingeRange {
  sign: number;
  min: number;
  max: number;
}

/**
 * Readings of the last solve: its final objective (solve.ts compares two
 * solves by it) and diagnostics for measurement scripts.
 */
export const refineStats = { iterations: 0, rows: 0, cost: 0, objective: 0, violation: 0, limits: 0, evalMs: 0, evals: 0, accMs: 0, facMs: 0, setupMs: 0, n: 0 };

export function refineFullBody(st: PoseState, spec: RefineSpec): void {
  refineStats.evalMs = 0;
  refineStats.evals = 0;
  refineStats.accMs = 0;
  refineStats.facMs = 0;
  const tSetup = performance.now();
  const s = st.rig.height / 1.75;
  // ------------------------------------------------------------ variables
  const dofs: Dof[] = [];
  let n = spec.legs ? 3 : 0;
  const add = (bone: string, kind: string, hingeAxis: Vector3 | null = null, range: HingeRange | null = null, maxTurnDeg: number | null = null): void => {
    if (!st.has(bone)) {
      return;
    }
    const base = st.local(bone).clone();
    let r: Dof['range'] = null;
    if (hingeAxis !== null && range !== null) {
      // the start's bend about the hinge axis
      const along = base.x * hingeAxis.x + base.y * hingeAxis.y + base.z * hingeAxis.z;
      r = { sign: range.sign, bend0: range.sign * 2 * Math.atan2(along, base.w), min: range.min * DEG, max: range.max * DEG };
    }
    const scale = PRIOR[kind] ?? 0.2;
    // while the roll is held (spec.holdRoll), the pelvis turns stiffly about
    // its forward axis
    const heldScale = kind === 'hips' && spec.holdRoll === true ? new Vector3(scale, scale, ROLL_HOLD * DEG) : null;
    dofs.push({ bone, hinge: hingeAxis, scale, heldScale, base, v: new Vector3(), col: n, range: r, maxTurn: maxTurnDeg === null ? null : maxTurnDeg * DEG });
    n += hingeAxis === null ? 3 : 1;
  };
  // the pelvis turns only where it also moves and the legs follow (standing
  // and gaits); a seated or kneeling body rests on it
  if (spec.legs) {
    add('hips', 'hips');
  }
  for (const b of ['spine', 'spine_mid', 'chest']) {
    add(b, b);
  }
  if (spec.look !== null) {
    add('neck', 'neck');
    add('head', 'head');
  }
  for (const k of ['l', 'r'] as const) {
    const sg = k === 'l' ? 1 : -1;
    if (spec.armCollisions || spec.hands.some((h) => h.k === k) || spec.obstacles.length > 0 || (spec.others ?? []).length > 0) {
      add(`${k}_upperarm`, 'upperarm');
      // the elbow bends about -X
      add(`${k}_forearm`, 'forearm', AX, { sign: -1, min: MIN_HINGE, max: MAX_ELBOW });
      add(`${k}_hand`, 'hand');
    }
    if (spec.fingers.includes(k)) {
      // a hand on a surface lays its fingers on it: the thumb's base and each
      // finger's first joint take part, lightly held and within their range
      // (a knuckle bends from slightly back to a right angle; the thumb's base
      // turns a little). Without the range a finger folded right over to keep
      // out of a table top.
      add(`${k}_thumb1`, 'finger', null, null, MAX_THUMB_TURN);
      // and its middle joint a little: with the base alone a flat hand's
      // thumb tip stayed 12 mm in a table top
      // (on a prop's surface only: on another figure the extra freedom
      // fought the body limit and lifted a seated figure off its chair)
      const onProp = spec.hands.some((h) => h.k === k && h.point !== null && h.cone === undefined);
      if (onProp) {
        add(`${k}_thumb2`, 'finger', null, null, MAX_THUMB_MID_TURN);
      }
      for (const f of ['index', 'middle', 'ring', 'pinky']) {
        // a finger curls about -sg Z (setLocalRotations)
        add(`${k}_${f}1`, 'finger', AZ, { sign: -sg, min: MIN_KNUCKLE, max: MAX_KNUCKLE });
      }
    }
    if (spec.legs) {
      add(`${k}_thigh`, 'thigh');
      // the knee bends about +X
      add(`${k}_shin`, 'shin', AX, { sign: 1, min: MIN_HINGE, max: MAX_KNEE });
      add(`${k}_foot`, 'foot');
    }
  }
  const pelvis = spec.legs;
  const delta0 = st.delta.clone();
  const t = new Vector3();

  // DOFs that move a point attached to a bone: its own and its ancestors'
  const chainCache = new Map<string, Dof[]>();
  const chain = (bone: string): Dof[] => {
    let c = chainCache.get(bone);
    if (c === undefined) {
      const anc = new Set<string>();
      let b: string | null = bone;
      while (b !== null) {
        anc.add(b);
        b = st.rig.bones.get(b)?.parent ?? null;
      }
      c = dofs.filter((d) => anc.has(d.bone));
      chainCache.set(bone, c);
    }
    return c;
  };

  const apply = (): void => {
    if (pelvis) {
      st.delta.set(delta0.x + t.x, delta0.y + t.y, delta0.z + t.z);
    }
    for (const d of dofs) {
      const q = d.hinge === null ? expmap(d.v) : expmap(d.hinge.clone().multiplyScalar(d.v.x));
      st.L.set(d.bone, d.base.clone().multiply(q));
    }
    st.fk();
  };

  // --------------------------------------------- fixed parts of the problem
  const legPairs = spec.legCollisions ? collisionPairs('leg') : [];
  const armPairs = spec.armCollisions ? collisionPairs('arm').filter(([m, o]) => !spec.exempt.has(m) && !spec.exempt.has(o)) : [];
  // Leg pairs may overlap as much as they do at rest or in the starting
  // pose, whichever is more: the solve keeps legs from going further into
  // each other, but does not push apart legs the animation already overlaps
  // (solve.ts repairs that before the solve). Pushing from deep inside a
  // stiff penalty made the solve choose between going around in front and
  // behind, differently from one phase to the next.
  const allowance = new Map(restOverlaps(st.rig));
  for (const [m, o] of legPairs) {
    const key = `${m}|${o}`;
    const now = overlapOf(st, m, o);
    if (now !== null) {
      allowance.set(key, Math.max(allowance.get(key) ?? 0, now));
    }
  }

  // a palm placed on an outside surface keeps its hand on the outer side of
  // that surface's plane. Obstacles alone do not say which side: a point in
  // a thin table top is pushed out of its nearest face, which can be the
  // underside, and the hand ended up under the table it should rest on
  // A palm on the head (a hand on the chin or cheek) keeps the rest of its
  // hand out of the head's capsule, measured from the skin. The reaching hand
  // is exempt from self-collision so that it can rest on the body; without
  // this its fingers ran up through the face. (The plane of the target
  // landmark, as for outside surfaces, let the fingers stand out in front of
  // the face instead.)
  const handsOnHead = new Set(spec.hands.filter((h) => h.parts.some((p) => {
    const b = st.landmarkBone(p.part);
    return b === 'head' || b === 'neck';
  })).map((h) => h.k));

  // skin samples kept above the floor, grouped by the bone each moves with
  // most. A group is checked only when its bone comes within reach of the
  // floor: its samples' farthest distance from the joint, measured at the
  // start, plus a margin for blending with neighbouring bones. A head that
  // starts high can still end on the floor (short arms hugging the shins
  // fold the torso down), so the groups are tested at every evaluation.
  interface Cluster { members: number[]; local: Vector3; r: number }
  interface FloorGroup { bone: string; reach: number; samples: number[]; clusters: Cluster[] }
  const floorGroups: FloorGroup[] = [];
  {
    const byBone = new Map<string, FloorGroup>();
    const seen = new Set<number>();
    for (const region of FLOOR_REGIONS) {
      for (const i of st.rig.skin.regions.get(region) ?? []) {
        if (seen.has(i)) {
          continue;
        }
        seen.add(i);
        const bone = st.skinBone(i);
        let grp = byBone.get(bone);
        if (grp === undefined) {
          grp = { bone, reach: 0, samples: [], clusters: [] };
          byBone.set(bone, grp);
          floorGroups.push(grp);
        }
        grp.samples.push(i);
        grp.reach = Math.max(grp.reach, st.skinPoint(i).distanceTo(st.posOf(bone)));
      }
    }
    for (const grp of floorGroups) {
      grp.reach += FLOOR_GROUP_MARGIN * s;
      // clusters of nearby samples (5 cm cells, by position in the group,
      // as positions in grp.samples), each culled by its own sphere
      const cell = 0.05 * s;
      const cells = new Map<string, number[]>();
      grp.samples.forEach((i, k) => {
        const p = st.skinPoint(i);
        const key = `${Math.floor(p.x / cell)},${Math.floor(p.y / cell)},${Math.floor(p.z / cell)}`;
        const list = cells.get(key);
        if (list === undefined) {
          cells.set(key, [k]);
        } else {
          list.push(k);
        }
      });
      // each cluster's centre in its bone's frame and its radius (with
      // slack for blending with neighbouring bones): placed each evaluation
      // without skinning its samples
      const boneRotInv = st.rotOf(grp.bone).clone().invert();
      const bonePos = st.posOf(grp.bone);
      grp.clusters = [...cells.values()].map((members) => {
        const c = new Vector3();
        for (const k of members) {
          c.add(st.skinPoint(grp.samples[k] ?? 0));
        }
        c.multiplyScalar(1 / members.length);
        let r0 = 0;
        for (const k of members) {
          r0 = Math.max(r0, st.skinPoint(grp.samples[k] ?? 0).distanceTo(c));
        }
        return { members, local: c.clone().sub(bonePos).applyQuaternion(boneRotInv), r: r0 + 0.03 * s };
      });
    }
  }
  // the scene the skin stays out of: every prop part and the ground
  const shapes: Shape[] = [
    ...spec.obstacles.map((box): Shape => ({ kind: 'box', box, c: Math.cos(box.yaw), s: Math.sin(box.yaw) })),
    // other figures' bodies, which this figure's hands and forearms keep out of
    ...(spec.others ?? []).map((c): Shape => ({ kind: 'capsule', a: c.a, b: c.b, r: c.r, figure: c.figure })),
  ];
  // the boxes the body sits on, and how thick its thighs are (soft tissue)
  const seatList = spec.contacts.map((c) => c.box).filter((b): b is Box => b !== undefined);
  const seatBoxes = new Set(spec.obstacles.filter((o) => seatList.some((b) => b === o || (b.center.distanceTo(o.center) < 1e-6 && b.half.distanceTo(o.half) < 1e-6))));
  const thighRadius = Math.min(st.rig.capsules.get('l_thigh')?.radius ?? 0.08 * s, st.rig.capsules.get('r_thigh')?.radius ?? 0.08 * s);
  shapes.push({ kind: 'plane', y: spec.groundY });
  // a row exists only within the largest multiplier shift of a shape, so
  // samples beyond it need not be looked at
  const band = (AL_MAX_SHIFT + 0.002) * s;
  // the squared depth of skin inside shapes, at the last evaluation
  let violation = 0;
  // augmented Lagrangian multipliers per (sample, shape), and the last
  // overlap measured for each active pair
  const alLambda = new Map<number, number>();
  const alLast = new Map<number, number>();
  // skin of a foot with a sole goal of its own (standing, walking) is placed
  // on its surface by that goal: the ground limit leaves it out, else the two
  // disagree over heel skin a rig weights to the shin (Quaternius)
  const soleSamples = new Set<number>();
  // only for a standing body: a resting one has nothing but the ground
  // limit to keep its feet and shins out of the floor
  const standing = spec.contacts.length === 0;
  for (const sole of standing ? spec.soles : []) {
    for (const i of st.rig.skin.regions.get(`${sole.k}_foot`) ?? []) {
      soleSamples.add(i);
    }
  }
  if (standing && spec.soles.length > 0) {
    // heel skin a rig weights to the shin counts as the foot's: anything
    // below the ankle in the zero pose
    const zero = new PoseState(st.rig);
    zero.fk();
    const ankleTop = Math.max(st.rig.ankleHeight.l, st.rig.ankleHeight.r) + 0.01 * s;
    const groundAtRest = Math.min(zero.posOf('l_foot').y - st.rig.ankleHeight.l, zero.posOf('r_foot').y - st.rig.ankleHeight.r);
    for (const i of st.rig.skin.regions.get('body') ?? []) {
      if (zero.skinPoint(i).y - groundAtRest < ankleTop) {
        soleSamples.add(i);
      }
    }
  }

  // points along each arm kept out of obstacles, with their radii
  interface ArmPoint { name: string; bone: string; r: number; at: () => Vector3 | undefined }
  const armPoints: ArmPoint[] = [];
  for (const k of ['l', 'r'] as const) {
    const side = k === 'l' ? 'left' : 'right';
    const palmBone = st.landmarkBone(`${side}_hand`);
    armPoints.push(
      { name: `${k}_elbow`, bone: `${k}_forearm`, r: 0.035 * s, at: () => st.P.get(`${k}_forearm`) },
      { name: `${k}_midforearm`, bone: `${k}_forearm`, r: 0.03 * s, at: () => st.P.get(`${k}_forearm`)?.clone().lerp(st.posOf(`${k}_hand`), 0.5) },
      { name: `${k}_wrist`, bone: `${k}_hand`, r: 0.025 * s, at: () => st.P.get(`${k}_hand`) },
    );
    if (palmBone !== undefined) {
      armPoints.push({ name: `${k}_palm`, bone: palmBone, r: 0.012 * s, at: () => st.landmark(`${side}_hand`)?.pos });
    }
    const endBone = st.boneOfPoint(`${k}_hand_end`);
    if (endBone !== undefined) {
      armPoints.push({ name: `${k}_hand_end`, bone: endBone, r: 0.01 * s, at: () => st.pointOf(`${k}_hand_end`) });
    }
    for (const f of ['thumb', 'index', 'middle', 'ring', 'pinky']) {
      for (const [joint, r] of [[`${k}_${f}2`, 0.009], [`${k}_${f}3`, 0.008], [`${k}_${f}_end`, 0.007]] as const) {
        const bone = st.boneOfPoint(joint);
        if (bone !== undefined) {
          armPoints.push({ name: joint, bone, r: r * s, at: () => st.pointOf(joint) });
        }
      }
    }
  }

  // ------------------------------------------------------------ residuals
  // Rows are built with their Jacobian when `withJ`; a row is the residual
  // and its gradient over the n variables.
  let axes: Vector3[][] = [];
  let origins: Vector3[] = [];
  const computeAxes = (): void => {
    axes = dofs.map((d) => {
      const R = st.rotOf(d.bone);
      return d.hinge === null ? AXES.map((a) => a.clone().applyQuaternion(R)) : [d.hinge.clone().applyQuaternion(R)];
    });
    origins = dofs.map((d) => st.posOf(d.bone).clone());
  };
  const dofIndex = new Map(dofs.map((d, i) => [d, i]));

  const r: number[] = [];
  const J: Float64Array[] = [];
  let withJ = false;
  let rollHeld = spec.holdRoll === true;
  // each row's group: the final objective leaves out the skin limits (their
  // rows carry the multipliers)
  let section = 'other';
  const rowSection: string[] = [];
  const row = (value: number): Float64Array | null => {
    r.push(value);
    rowSection.push(section);
    if (!withJ) {
      return null;
    }
    const g = new Float64Array(n);
    J.push(g);
    return g;
  };
  /** row += coeff * dir . dp, p a point moving rigidly with `bone` */
  const addPoint = (g: Float64Array | null, coeff: number, dir: Vector3, p: Vector3, bone: string): void => {
    if (g === null || coeff === 0) {
      return;
    }
    if (pelvis) {
      g[0] = (g[0] ?? 0) + coeff * dir.x;
      g[1] = (g[1] ?? 0) + coeff * dir.y;
      g[2] = (g[2] ?? 0) + coeff * dir.z;
    }
    for (const d of chain(bone)) {
      const i = dofIndex.get(d) ?? 0;
      const o = origins[i] ?? p;
      const w = new Vector3().subVectors(p, o).cross(dir);
      (axes[i] ?? []).forEach((a, j) => {
        g[d.col + j] = (g[d.col + j] ?? 0) + coeff * a.dot(w);
      });
    }
  };
  /** row += coeff * dir . dv, v a direction turning with `bone` */
  const addTurn = (g: Float64Array | null, coeff: number, dir: Vector3, v: Vector3, bone: string): void => {
    if (g === null || coeff === 0) {
      return;
    }
    const w = new Vector3().crossVectors(v, dir);
    for (const d of chain(bone)) {
      const i = dofIndex.get(d) ?? 0;
      (axes[i] ?? []).forEach((a, j) => {
        g[d.col + j] = (g[d.col + j] ?? 0) + coeff * a.dot(w);
      });
    }
  };

  // the shoulder range allows what an arm's authored pose already has (a
  // sprint's arm swings far back); a reaching arm gets none, since its
  // starting pose comes from the hand IK, not the pose
  // balance: a body standing on planted feet, its hands not holding
  // anything, keeps its centre of mass over the hull of its soles (Boulic's
  // inverse kinetics; segment masses after Winter). The hull is taken at the
  // start: the planted feet hold their place
  let balanceHull: [number, number][] | null = null;
  if (spec.legs && spec.gait !== true && spec.contacts.length === 0 && spec.feet.length > 0 && spec.feet.every((f) => f.w >= 0.95 || f.w <= 0.05)
    && spec.hands.every((h) => h.point === null)) {
    const pts: [number, number][] = [];
    for (const f of spec.feet) {
      if (f.w < 0.95) {
        continue;
      }
      const samples = st.rig.skin.regions.get(`${f.k}_foot`) ?? [];
      const ps = samples.map((i) => st.skinPoint(i));
      const low = Math.min(...ps.map((p) => p.y));
      for (const p of ps) {
        if (p.y < low + 0.015 * s) {
          pts.push([p.x, p.z]);
        }
      }
    }
    if (pts.length >= 3) {
      balanceHull = convexHull2(pts);
    }
  }
  const shoulderAllow = new Map<Side, { back: number; across: number }>();
  {
    const chestBone0 = ['chest', 'spine_mid', 'spine', 'hips'].find((b) => st.has(b)) ?? 'hips';
    for (const k of ['l', 'r'] as const) {
      if (spec.hands.some((h) => h.k === k) || !st.has(`${k}_upperarm`) || !st.has(`${k}_forearm`)) {
        continue;
      }
      const Rc = st.rotOf(chestBone0);
      const dir = st.posOf(`${k}_forearm`).clone().sub(st.posOf(`${k}_upperarm`)).normalize();
      const back = -dir.dot(AZ.clone().applyQuaternion(Rc));
      const outward = dir.dot(AX.clone().applyQuaternion(Rc).multiplyScalar(k === 'l' ? 1 : -1));
      shoulderAllow.set(k, { back: back + 0.02, across: -outward + 0.02 });
    }
  }

  // anatomical ranges (anatomy.ts) of the joints the solve moves freely:
  // wrists, shoulders' twist, neck, trunk and hips. A joint the author posed
  // keeps whatever range its pose already uses; a joint the hand IK placed
  // gets none
  const dofByBone = new Map(dofs.map((d) => [d.bone, d]));
  const pathFrom = (top: string, bone: string): string[] | null => {
    const path: string[] = [];
    let b: string | null = bone;
    while (b !== null && b !== top) {
      path.unshift(b);
      b = st.rig.bones.get(b)?.parent ?? null;
    }
    return b === top ? path : null;
  };
  const product = (path: string[], L: (b: string) => Quaternion): Quaternion => path.reduce((q, b) => q.multiply(L(b)), new Quaternion());
  const rangeJoints: RangeJoint[] = [];
  const tensionJoints: TensionJoint[] = [];
  const addRange = (bones: string[] | null, read: (L: (b: string) => Quaternion) => number[], authored: boolean): void => {
    if (bones === null || !bones.some((b) => dofByBone.get(b)?.hinge === null)) {
      return;
    }
    const start = read((b) => st.local(b));
    rangeJoints.push({ bones, read, allow: start.map((x) => (authored ? Math.max(0, x + 2 * DEG) : 0)) });
  };
  // passive tension: each joint's shares of its range in use, read at the
  // start; a row charges the tension added beyond the start's
  const addTension = (bones: string[] | null, read: (L: (b: string) => Quaternion) => number[]): void => {
    if (bones === null || !bones.some((b) => dofByBone.get(b)?.hinge === null)) {
      return;
    }
    const authored = spec.authored;
    tensionJoints.push({ bones, read, base: read((b) => authored?.get(b) ?? st.local(b)).map((u) => tension(u, TENSION_K)) });
  };
  // the authored bend of each hinge (as the range's bend0 reads the start)
  const authoredBend = new Map<Dof, number>();
  for (const d of dofs) {
    const q = spec.authored?.get(d.bone);
    if (d.range !== null && d.hinge !== null && q !== undefined) {
      const along = q.x * d.hinge.x + q.y * d.hinge.y + q.z * d.hinge.z;
      authoredBend.set(d, d.range.sign * 2 * Math.atan2(along, q.w));
    }
  }
  const tensionWeight = spec.tensionWeight ?? W.tension;
  if (tensionWeight > 0) {
    const top = ['chest', 'spine_mid', 'spine', 'hips'].find((b) => st.has(b)) ?? 'hips';
    for (const k of ['l', 'r'] as const) {
      const sgn = k === 'l' ? 1 : -1;
      if (st.has(`${k}_hand`)) {
        addTension([`${k}_hand`], (L) => wristShares(L(`${k}_hand`), sgn));
      }
      const arm = pathFrom(top, `${k}_upperarm`);
      if (arm !== null) {
        addTension(arm, (L) => shoulderShares(product(arm, L), sgn));
      }
      if (st.has(`${k}_thigh`)) {
        addTension([`${k}_thigh`], (L) => hipShares(L(`${k}_thigh`), sgn));
      }
    }
    const head = st.has('head') ? pathFrom(top, 'head') : null;
    if (head !== null) {
      addTension(head, (L) => neckShares(product(head, L)));
    }
    const trunk = pathFrom('hips', top);
    if (trunk !== null && trunk.length > 0) {
      addTension(trunk, (L) => trunkShares(product(trunk, L)));
    }
  }
  {
    const top = ['chest', 'spine_mid', 'spine', 'hips'].find((b) => st.has(b)) ?? 'hips';
    for (const k of ['l', 'r'] as const) {
      const sgn = k === 'l' ? 1 : -1;
      const reaching = spec.hands.some((h) => h.k === k);
      if (st.has(`${k}_hand`)) {
        addRange([`${k}_hand`], (L) => wristExcess(L(`${k}_hand`), sgn), !reaching);
      }
      const arm = pathFrom(top, `${k}_upperarm`);
      if (arm !== null) {
        addRange(arm, (L) => shoulderExcess(product(arm, L), sgn), !reaching);
      }
      if (st.has(`${k}_thigh`)) {
        addRange([`${k}_thigh`], (L) => hipExcess(L(`${k}_thigh`), sgn), true);
      }
    }
    const head = st.has('head') ? pathFrom(top, 'head') : null;
    if (head !== null) {
      addRange(head, (L) => neckExcess(product(head, L)), spec.look === null);
    }
    const trunk = pathFrom('hips', top);
    if (trunk !== null && trunk.length > 0) {
      addRange(trunk, (L) => trunkExcess(product(trunk, L)), true);
    }
  }

  const evaluate = (jac: boolean): void => {
    const tEval = performance.now();
    evaluateInner(jac);
    refineStats.evalMs += performance.now() - tEval;
    refineStats.evals += 1;
  };
  const evaluateInner = (jac: boolean): void => {
    r.length = 0;
    rowSection.length = 0;
    J.length = 0;
    withJ = jac;
    if (jac) {
      computeAxes();
    }
    // pose prior
    section = 'prior pelvis move';
    if (pelvis) {
      for (let a = 0; a < 3; a++) {
        const g = row(t.getComponent(a) / PRIOR_PELVIS.getComponent(a));
        if (g !== null) {
          g[a] = 1 / PRIOR_PELVIS.getComponent(a);
        }
      }
    }
    for (const d of dofs) {
      section = `prior ${d.bone}`;
      if (d.hinge !== null) {
        const g = row(d.v.x / d.scale);
        if (g !== null) {
          g[d.col] = 1 / d.scale;
        }
        continue;
      }
      // the step changes the accumulated rotation through the inverse right
      // Jacobian of SO(3)
      const cols = jac ? AXES.map((e) => jacobianInverse(d.v, e, 1)) : [];
      for (let a = 0; a < 3; a++) {
        const sc = rollHeld && d.heldScale !== null ? d.heldScale.getComponent(a) : d.scale;
        const g = row(d.v.getComponent(a) / sc);
        if (g !== null) {
          cols.forEach((c, j) => {
            g[d.col + j] = c.getComponent(a) / sc;
          });
        }
      }
    }
    // planted feet: ankle at its target, foot in its planted orientation
    section = 'feet';
    for (const f of spec.feet) {
      const bone = `${f.k}_foot`;
      const ankle = st.posOf(bone);
      const sw = Math.sqrt(f.w) / (f.tol ?? 0.0005);
      // a resting foot may slide on the floor more than it may lift (tolXZ)
      const swXZ = Math.sqrt(f.w) / (f.tolXZ ?? f.tol ?? 0.0005);
      AXES.forEach((e, a) => {
        const w = a === 1 ? sw : swXZ;
        addPoint(row(w * (ankle.getComponent(a) - f.ankle.getComponent(a))), w, e, ankle, bone);
      });
      const err = rotvec(st.rotOf(bone).clone().multiply(f.rot.clone().invert()));
      const so = Math.sqrt(W.footTurn * f.w);
      const rows = AXES.map((_, a) => row(so * err.getComponent(a)));
      if (jac) {
        for (const d of chain(bone)) {
          const i = dofIndex.get(d) ?? 0;
          (axes[i] ?? []).forEach((ax, j) => {
            const de = jacobianInverse(err, ax, -1);
            rows.forEach((g, a) => {
              if (g !== null) {
                g[d.col + j] = (g[d.col + j] ?? 0) + so * de.getComponent(a);
              }
            });
          });
        }
      }
    }
    // soles stay above their surface; the penalty starts just below it, so a
    // sole the contact goal puts exactly on it is not in the quadratic zone
    section = 'soles';
    for (const sole of spec.soles) {
      const side = sole.k === 'l' ? 'left' : 'right';
      const sw = Math.sqrt(W.sole);
      // the foot's skin samples, or its sole landmarks without skin
      const skin = st.rig.skin.regions.get(`${sole.k}_foot`) ?? [];
      const pts: { pos: Vector3; bone: string }[] = skin.length > 0
        ? skin.map((i) => ({ pos: st.skinPoint(i), bone: st.skinBone(i) }))
        : ['heel', 'ball_sole', 'toes']
          .map((p) => ({ pos: st.landmark(`${side}_${p}`)?.pos, bone: st.landmarkBone(`${side}_${p}`) }))
          .filter((p): p is { pos: Vector3; bone: string } => p.pos !== undefined && p.bone !== undefined);
      for (const p of pts) {
        const x = sole.y - 2 * HINGE_M - p.pos.y;
        if (x > 0) {
          addPoint(row(sw * hinge(x, HINGE_M)), -sw * hingeSlope(x, HINGE_M), AY, p.pos, p.bone);
        }
      }
    }
    // body parts resting on a surface: the lowest of their points (a smooth
    // minimum, so the contact moves smoothly between points) on it
    // a seat on a prop is supported: the point under the pelvis lies over
    // the seat, a little in from its edges. The contact alone held only the
    // lowest skin on the seat, and a figure leaning back slid off a beam's
    // front edge with a thigh still touching it
    section = 'contacts';
    for (const c of spec.contacts) {
      const box = c.box;
      const seatLm = c.points.includes('seat') ? st.landmark('seat') : undefined;
      const seatBone = st.landmarkBone('seat');
      if (box === undefined || seatLm === undefined || seatBone === undefined) {
        continue;
      }
      const cy = Math.cos(box.yaw);
      const sy = Math.sin(box.yaw);
      const axX = new Vector3(cy, 0, -sy);
      const axZ = new Vector3(sy, 0, cy);
      const rel = seatLm.pos.clone().sub(box.center);
      const swp = Math.sqrt(W.contact);
      for (const [ax, half] of [[axX, box.half.x], [axZ, box.half.z]] as const) {
        const margin = Math.min(SEAT_MARGIN * s, 0.5 * half);
        const along = rel.dot(ax);
        const x = Math.abs(along) - (half - margin);
        if (x > 0) {
          const dir = ax.clone().multiplyScalar(Math.sign(along));
          addPoint(row(swp * hinge(x, HINGE_M)), swp * hingeSlope(x, HINGE_M), dir, seatLm.pos, seatBone);
        }
      }
    }
    for (const c of spec.contacts) {
      const pts: { pos: Vector3; bone: string }[] = c.samples.length > 0
        ? c.samples.map((i) => ({ pos: st.skinPoint(i), bone: st.skinBone(i) }))
        : c.points
          .map((name) => ({ pos: st.landmark(name)?.pos, bone: st.landmarkBone(name) }))
          .filter((p): p is { pos: Vector3; bone: string } => p.pos !== undefined && p.bone !== undefined);
      if (pts.length === 0 || c.w <= 0) {
        continue;
      }
      // a softmax-weighted mean of the heights: within one width of the
      // lowest point however many points lie near it (a log-sum-exp minimum
      // sits width * ln(count) below it, a centimetre over a part's skin)
      // each point's gap to the surface: its height above it, or its
      // distance to the box it rests on
      const box = c.box;
      const gaps = pts.map((p) => (box === undefined ? { v: p.pos.y - c.y, dir: AY } : (() => {
        const q = boxDistance(p.pos, box);
        return { v: q.d, dir: q.grad };
      })()));
      const m = Math.min(...gaps.map((q) => q.v));
      const e = gaps.map((q) => Math.exp(-(q.v - m) / CONTACT_SOFT_MIN));
      const sum = e.reduce((a, b) => a + b, 0);
      const low = gaps.reduce((acc, q, i) => acc + (e[i] ?? 0) * q.v, 0) / sum;
      const sw = Math.sqrt(c.w) / c.tol;
      const g = row(sw * low);
      pts.forEach((p, i) => {
        const share = (e[i] ?? 0) / sum;
        const q = gaps[i];
        if (share > 1e-4 && q !== undefined) {
          addPoint(g, sw * share * (1 - (q.v - low) / CONTACT_SOFT_MIN), q.dir, p.pos, p.bone);
        }
      });
    }
    // a body resting on the floor keeps its skin (or, without skin, every
    // landmark) above it
    // contact limits: each bone group's skin samples near each shape, one
    // augmented Lagrangian row per sample (the sample may not come closer
    // than D_MIN, or sink deeper than its soft tissue allows)
    violation = 0;
    alLast.clear();
    section = 'shapes';
    for (const grp of floorGroups) {
      const bp = st.posOf(grp.bone);
      // another figure's body stops only the hand reaching it: bodies the
      // scene overlaps on purpose (a dip, an embrace) are left be
      const handOf = HAND_GROUP.test(grp.bone) ? (grp.bone.startsWith('l_') ? 'l' : 'r') : null;
      const reached = handOf === null ? undefined : spec.handFigures?.[handOf];
      const candidates = shapes.filter((sh) => (sh.kind !== 'capsule' || (reached !== undefined && sh.figure === reached)) && shapeDistanceOnly(sh, bp) - grp.reach <= band);
      if (candidates.length === 0) {
        continue;
      }
      // the group's samples once, and a tight sphere around them
      // cluster spheres placed with the bone; samples skinned only when a
      // cluster is near a shape
      const R = st.rotOf(grp.bone);
      const centre = new Vector3();
      let count = 0;
      const spheres = grp.clusters.map((cl) => {
        const c = cl.local.clone().applyQuaternion(R).add(bp);
        centre.addScaledVector(c, cl.members.length);
        count += cl.members.length;
        return { c, r: cl.r, members: cl.members };
      });
      centre.multiplyScalar(1 / Math.max(1, count));
      // a tight sphere around the whole group, from its clusters
      let groupR = 0;
      for (const sp of spheres) {
        groupR = Math.max(groupR, sp.c.distanceTo(centre) + sp.r);
      }
      const ptCache = new Map<number, Vector3>();
      const ptOf = (k: number): Vector3 => {
        let p = ptCache.get(k);
        if (p === undefined) {
          p = st.skinPoint(grp.samples[k] ?? 0);
          ptCache.set(k, p);
        }
        return p;
      };
      for (const sh of candidates) {
        if (shapeDistanceOnly(sh, centre) - groupR > band) {
          continue;
        }
        const ks: number[] = [];
        for (const sp of spheres) {
          if (shapeDistanceOnly(sh, sp.c) - sp.r <= band) {
            ks.push(...sp.members);
          }
        }
        if (ks.length === 0) {
          continue;
        }
        const near: { p: Vector3; d: number; n: Vector3; key: number }[] = [];
        const shapeIndex = shapes.indexOf(sh);
        let dmin = Infinity;
        for (const k of ks) {
          if (sh.kind === 'plane' && soleSamples.has(grp.samples[k] ?? -1)) {
            continue;
          }
          const p = ptOf(k);
          let d = shapeDistanceOnly(sh, p);
          if (d < band) {
            let nrm: Vector3 | null = null;
            if (d < 0) {
              // inside: out through the face toward the group's centre
              const q = sidedDistance(sh, p, centre);
              d = q.d;
              nrm = q.grad;
            }
            near.push({ p, d, n: nrm ?? AY, key: (grp.samples[k] ?? 0) * 256 + shapeIndex });
            if (nrm === null) {
              (near[near.length - 1] as { needsGrad?: boolean }).needsGrad = true;
            }
            dmin = Math.min(dmin, d);
          }
        }
        if (jac) {
          // directions only for the samples that shape a row
          for (const q of near as ({ p: Vector3; d: number; n: Vector3; needsGrad?: boolean })[]) {
            if (q.needsGrad === true && q.d - dmin < 10 * ROW_SHARE_WIDTH) {
              q.n = shapeDistance(sh, q.p).grad;
            }
          }
        }
        if (near.length === 0) {
          continue;
        }
        // one row per sample: sqrt(rho) * hinge(g + lambda / rho), with
        // g = D_MIN - d; the multiplier grows by the remaining overlap every
        // few steps, so the push builds up without a stiff weight
        const sr = Math.sqrt(AL_RHO);
        for (const q of near) {
          // soft tissue gives against furniture edges, not against the
          // floor: most against the seat it sits on (a thigh draped over a
          // seat's front edge, a fraction of the thigh's own thickness),
          // a little against anything else; skin gives where a hand presses
          // another figure
          let soft = sh.kind === 'capsule' ? FIGURE_SOFT * s : sh.kind === 'box' && SOFT_BONES.has(grp.bone) ? SOFT_DEPTH * s : 0;
          if (sh.kind === 'box' && soft > 0 && grp.bone !== 'hips' && seatBoxes.has(sh.box)) {
            // a thigh over the seat's edge, tapering to the base allowance
            // two thigh radii in from it (buttocks do not sink further)
            const dx = q.p.x - sh.box.center.x;
            const dz = q.p.z - sh.box.center.z;
            const lx = sh.c * dx - sh.s * dz;
            const lz = sh.s * dx + sh.c * dz;
            const inset = Math.min(sh.box.half.x - Math.abs(lx), sh.box.half.z - Math.abs(lz));
            const t = Math.max(0, Math.min(1, inset / (2 * thighRadius)));
            soft = SEAT_SOFT_FRACTION * thighRadius * (1 - t) + soft * t;
          }
          const gv = (soft > 0 ? -soft : D_MIN) - q.d;
          const lam = alLambda.get(q.key) ?? 0;
          const x = gv + lam / AL_RHO;
          if (gv > 0) {
            violation += gv * gv;
          }
          if (x <= 0) {
            continue;
          }
          alLast.set(q.key, gv);
          if (q.n === AY && (q as { needsGrad?: boolean }).needsGrad === true) {
            q.n = shapeDistance(sh, q.p).grad;
          }
          addPoint(row(sr * hinge(x, HINGE_M)), -sr * hingeSlope(x, HINGE_M), q.n, q.p, grp.bone);
        }
      }
    }
    if (floorGroups.length === 0 && spec.landmarksAbove !== null) {
      const sw = Math.sqrt(W.sole);
      for (const def of LANDMARKS) {
        if (spec.landmarksAboveSkip.has(def.name)) {
          continue;
        }
        const lm = st.landmark(def.name);
        const bone = st.landmarkBone(def.name);
        if (lm === undefined || bone === undefined) {
          continue;
        }
        const x = spec.landmarksAbove - 2 * HINGE_M - lm.pos.y;
        if (x > 0) {
          addPoint(row(sw * hinge(x, HINGE_M)), -sw * hingeSlope(x, HINGE_M), AY, lm.pos, bone);
        }
      }
    }
    // hand reaches: the palm 12 mm off the target surface, facing into it
    section = 'hands';
    for (const h of spec.hands) {
      const side = h.k === 'l' ? 'left' : 'right';
      const palm = st.landmark(`${side}_hand`);
      const palmBone = st.landmarkBone(`${side}_hand`);
      if (palm === undefined || palmBone === undefined) {
        continue;
      }
      // a palm on the figure's own thigh, knee or shin rests on its top
      const parts = h.parts
        .map((p) => {
          const top = limbTop(st, p.part, h.restAngle);
          return top !== null
            ? { lm: { pos: top.pos, normal: top.normal } as { pos: Vector3; normal: Vector3 | null } | undefined, bone: top.bone as string | undefined, weight: p.weight }
            : { lm: st.landmark(p.part), bone: st.landmarkBone(p.part), weight: p.weight };
        })
        .filter((p): p is { lm: { pos: Vector3; normal: Vector3 | null }; bone: string; weight: number } => p.lm !== undefined && p.bone !== undefined);
      let goal: Vector3;
      let normal: Vector3 | null = h.normal;
      if (h.point !== null) {
        goal = h.point.clone();
      } else {
        goal = new Vector3();
        const nsum = new Vector3();
        for (const p of parts) {
          goal.addScaledVector(p.lm.pos, p.weight);
          if (p.lm.normal !== null) {
            nsum.addScaledVector(p.lm.normal, p.weight);
          }
        }
        normal = nsum.lengthSq() > 1e-8 ? nsum.normalize() : null;
      }
      // a palm on an outside surface sits the measured depth of the palm's
      // skin off it (the landmark is inside the hand), so the reach and the
      // contact limits agree. A palm on the body keeps a fixed offset
      if (normal !== null) {
        goal.addScaledVector(normal, h.point !== null ? palmDepth(st, h.k) + 0.001 : 0.012 * s);
      }
      // a robust reach (Huber): beyond REACH_ROBUST the pull stops growing,
      // so a target the arm cannot get to (behind the back, across a table)
      // does not override the joints' range, the obstacles and the pose; the
      // hand falls short instead of the body folding or the arm twisting
      const err = palm.pos.distanceTo(goal);
      const delta = REACH_ROBUST * s;
      const sw = Math.sqrt(W.reach) * (err > delta ? Math.sqrt(delta / err) : 1);
      AXES.forEach((e, a) => {
        const g = row(sw * (palm.pos.getComponent(a) - goal.getComponent(a)));
        addPoint(g, sw, e, palm.pos, palmBone);
        for (const p of parts) {
          addPoint(g, -sw * p.weight, e, p.lm.pos, p.bone);
        }
      });
      // the fingers of a resting palm point the way it rests (along the
      // figure's own limb toward its end, else away from the shoulder), not
      // back at the body: one-sided, past FINGERS_BACK from that direction
      if (normal !== null) {
        const top = h.parts.length === 1 && h.parts[0] !== undefined ? limbTop(st, h.parts[0].part, h.restAngle) : null;
        const way = top !== null ? top.along.clone() : goal.clone().sub(st.posOf(`${h.k}_upperarm`));
        way.addScaledVector(normal, -way.dot(normal));
        if (way.lengthSq() > 1e-8) {
          way.normalize();
          const fingers = AY.clone().negate().applyQuaternion(st.rotOf(`${h.k}_hand`));
          const c = Math.max(-1, Math.min(1, fingers.dot(way)));
          const angle = Math.acos(c);
          const x = angle - FINGERS_BACK * DEG;
          if (x > 0) {
            const sf = Math.sqrt(W.palmTurn);
            const g = row(sf * hinge(x, HINGE_RAD));
            // d(angle) = -(way . dfingers) / sin(angle)
            addTurn(g, -sf * hingeSlope(x, HINGE_RAD) / Math.max(1e-6, Math.sin(angle)), way, fingers, `${h.k}_hand`);
          }
        }
      }
      if (normal !== null && palm.normal !== null && (h.point === null || h.cone !== undefined)) {
        // a palm on the body (a knee, a shoulder) faces it within a cone: the
        // parts are round, and holding the palm square to the landmark's
        // normal twisted the upper arm and raised the elbow when the forearm
        // could turn no further
        const sn = Math.sqrt(W.palmTurn);
        const pn = palm.normal;
        const nn = normal;
        const c = Math.max(-1, Math.min(1, -pn.dot(nn)));
        const angle = Math.acos(c);
        const x = angle - (h.cone ?? PALM_CONE) * DEG;
        if (x > 0) {
          const g = row(sn * hinge(x, HINGE_RAD));
          // d(angle) = (nn . dpn + pn . dnn) / sin(angle)
          const k = sn * hingeSlope(x, HINGE_RAD) / Math.max(1e-6, Math.sin(angle));
          addTurn(g, k, nn, pn, palmBone);
          for (const p of parts) {
            if (p.lm.normal !== null) {
              addTurn(g, k * p.weight, pn, p.lm.normal, p.bone);
            }
          }
        }
      } else if (normal !== null && palm.normal !== null) {
        const sn = Math.sqrt(W.palmTurn);
        const pn = palm.normal;
        const nn = normal;
        AXES.forEach((e, a) => {
          const g = row(sn * (pn.getComponent(a) + nn.getComponent(a)));
          addTurn(g, sn, e, pn, palmBone);
          for (const p of parts) {
            if (p.lm.normal !== null) {
              addTurn(g, sn * p.weight, e, p.lm.normal, p.bone);
            }
          }
        });
      }
    }
    // the gaze: the head's forward axis toward the look target (from the
    // eyes; their own motion is left out of the Jacobian, a small term)
    section = 'look';
    if (spec.look !== null && st.has('head')) {
      const eyes = st.landmark('eyes')?.pos ?? st.posOf('head');
      const dir = spec.look.clone().sub(eyes);
      if (dir.lengthSq() > 1e-8) {
        dir.normalize();
        const fwd = AZ.clone().applyQuaternion(st.rotOf('head'));
        const sg = Math.sqrt(W.gaze);
        // the eyes cover the last GAZE_SLACK: the face is held toward the
        // target only beyond it. Holding it exactly made a look over the
        // shoulder drag the trunk round, against the reaches and the arms
        const angle = Math.acos(Math.max(-1, Math.min(1, fwd.dot(dir))));
        const x = angle - GAZE_SLACK * DEG;
        if (x > 0) {
          const g = row(sg * hinge(x, HINGE_RAD));
          // d(angle) = -(dir . dfwd) / sin(angle)
          addTurn(g, -sg * hingeSlope(x, HINGE_RAD) / Math.max(1e-6, Math.sin(angle)), dir, fwd, 'head');
        }
      }
    }
    // shoulder range: the upper arm (shoulder to elbow) points at most
    // SHOULDER_BACK behind the chest's plane, and while behind it does not
    // cross the back. An arm sent to the far side swung round behind the
    // back and stretched the shoulder skin; it now reaches across the front
    // or falls short. Only the arm's own joints below the chest count: the
    // chest turning carries the limit with it
    const sl0 = 1 / SHOULDER_TOL;
    const chestBone = ['chest', 'spine_mid', 'spine', 'hips'].find((b) => st.has(b)) ?? 'hips';
    const above = new Set(chain(chestBone).map((d) => d.bone));
    for (const k of ['l', 'r'] as const) {
      const ua = `${k}_upperarm`;
      const fa = `${k}_forearm`;
      if (!st.has(ua) || !st.has(fa)) {
        continue;
      }
      const sgn = k === 'l' ? 1 : -1;
      const Rc = st.rotOf(chestBone);
      const fwdW = AZ.clone().applyQuaternion(Rc);
      const outW = AX.clone().applyQuaternion(Rc).multiplyScalar(sgn);
      const dir = st.posOf(fa).clone().sub(st.posOf(ua)).normalize();
      const turnRow = (value: number, slope: number, along: Vector3): void => {
        const g = row(sl0 * value);
        if (g === null) {
          return;
        }
        // d(value)/d(turn about a) = slope * along . (a x dir) = slope * a . (dir x along)
        const w = new Vector3().crossVectors(dir, along);
        for (const d of chain(ua)) {
          if (above.has(d.bone)) {
            continue;
          }
          const i = dofIndex.get(d) ?? 0;
          (axes[i] ?? []).forEach((a, j) => {
            g[d.col + j] = (g[d.col + j] ?? 0) + sl0 * slope * a.dot(w);
          });
        }
      };
      const back = -dir.dot(fwdW);
      const allow = shoulderAllow.get(k) ?? { back: 0, across: 0 };
      const x1 = back - Math.max(Math.sin(SHOULDER_BACK * DEG), allow.back);
      if (x1 > 0) {
        turnRow(hinge(x1, HINGE_RAD), hingeSlope(x1, HINGE_RAD), fwdW.clone().negate());
      }
      const outward = dir.dot(outW);
      if (back > 0.15) {
        const x2 = -outward - Math.max(0.1, allow.across);
        if (x2 > 0) {
          turnRow(hinge(x2, HINGE_RAD), hingeSlope(x2, HINGE_RAD), outW.clone().negate());
        }
      }
    }
    // anatomical ranges: derivatives by turning each free bone of the joint
    // a little about its own axes (the solve's columns: L <- L exp(d))
    const sr = Math.sqrt(W.range);
    section = 'range';
    for (const j of rangeJoints) {
      const cur = j.read((b) => st.local(b));
      const active: { x: number; i: number }[] = [];
      cur.forEach((v, i) => {
        const x = v - (j.allow[i] ?? 0);
        if (x > 0) {
          active.push({ x, i });
        }
      });
      if (active.length === 0) {
        continue;
      }
      const grads = active.map(() => new Map<number, number>());
      if (withJ) {
        for (const b of j.bones) {
          const d = dofByBone.get(b);
          if (d === undefined || d.hinge !== null) {
            continue;
          }
          for (let a = 0; a < 3; a++) {
            const turned = st.local(b).clone().multiply(new Quaternion().setFromAxisAngle(AXES[a] ?? AX, RANGE_FD));
            const vals = j.read((bb) => (bb === b ? turned : st.local(bb)));
            active.forEach((o, m) => {
              grads[m]?.set(d.col + a, ((vals[o.i] ?? 0) - (cur[o.i] ?? 0)) / RANGE_FD);
            });
          }
        }
      }
      active.forEach((o, m) => {
        const g = row(sr * hinge(o.x, HINGE_RAD));
        if (g !== null) {
          for (const [c, v] of grads[m] ?? []) {
            g[c] = (g[c] ?? 0) + sr * hingeSlope(o.x, HINGE_RAD) * v;
          }
        }
      });
    }
    // passive tension added beyond the start's, per joint direction
    section = 'tension';
    const st2 = Math.sqrt(tensionWeight);
    for (const j of tensionJoints) {
      const cur = j.read((b) => st.local(b));
      const active: { x: number; i: number }[] = [];
      cur.forEach((u, i) => {
        const x = tension(u, TENSION_K) - (j.base[i] ?? 0);
        if (x > 0) {
          active.push({ x, i });
        }
      });
      if (active.length === 0) {
        continue;
      }
      const grads = active.map(() => new Map<number, number>());
      if (withJ) {
        for (const b of j.bones) {
          const d = dofByBone.get(b);
          if (d === undefined || d.hinge !== null) {
            continue;
          }
          for (let a = 0; a < 3; a++) {
            const turned = st.local(b).clone().multiply(new Quaternion().setFromAxisAngle(AXES[a] ?? AX, RANGE_FD));
            const vals = j.read((bb) => (bb === b ? turned : st.local(bb)));
            active.forEach((o, m) => {
              grads[m]?.set(d.col + a, (tension(vals[o.i] ?? 0, TENSION_K) - tension(cur[o.i] ?? 0, TENSION_K)) / RANGE_FD);
            });
          }
        }
      }
      active.forEach((o, m) => {
        const g = row(st2 * o.x);
        if (g !== null) {
          for (const [c, v] of grads[m] ?? []) {
            g[c] = (g[c] ?? 0) + st2 * v;
          }
        }
      });
    }
    // the elbows and knees: straightening or folding from their slack bend
    for (const d of dofs) {
      const neutral = d.bone.endsWith('_forearm') ? HINGE_NEUTRAL_DEG.elbow : d.bone.endsWith('_shin') ? HINGE_NEUTRAL_DEG.knee : null;
      if (d.range === null || neutral === null || tensionWeight <= 0) {
        continue;
      }
      const { sign, bend0, max } = d.range;
      const bend = bend0 + sign * d.v.x;
      const n0 = neutral * DEG;
      const u = hingeShares(bend, n0, max);
      const u0 = hingeShares(authoredBend.get(d) ?? bend0, n0, max);
      // d share / d bend: -1 / neutral toward straight, 1 / (max - neutral) toward folded
      const du = [-1 / n0, 1 / (max - n0)];
      for (let i = 0; i < 2; i++) {
        const x = tension(u[i] ?? 0, TENSION_K) - tension(u0[i] ?? 0, TENSION_K);
        if (x <= 0) {
          continue;
        }
        const ui = u[i] ?? 0;
        const slope = (TENSION_K * Math.cosh(TENSION_K * ui)) / Math.sinh(TENSION_K);
        const g = row(st2 * x);
        if (g !== null) {
          g[d.col] = (g[d.col] ?? 0) + st2 * slope * (du[i] ?? 0) * sign;
        }
      }
    }
    // hinges (knees, elbows, knuckles) within their range, and free joints
    // with a turn limit (the thumb's base) within it
    const sl = Math.sqrt(W.limit);
    for (const d of dofs) {
      if (d.range !== null) {
        const { sign, bend0, min, max } = d.range;
        const bend = bend0 + sign * d.v.x;
        for (const [x, dir] of [[min - bend, -sign], [bend - max, sign]] as const) {
          if (x > 0) {
            const g = row(sl * hinge(x, HINGE_RAD));
            if (g !== null) {
              g[d.col] = (g[d.col] ?? 0) + sl * hingeSlope(x, HINGE_RAD) * dir;
            }
          }
        }
      }
      if (d.maxTurn !== null) {
        const turn = d.v.length();
        const x = turn - d.maxTurn;
        if (x > 0) {
          const g = row(sl * hinge(x, HINGE_RAD));
          if (g !== null) {
            // d|v| = (v / |v|) . Jr^-1(v) d
            const unit = d.v.clone().multiplyScalar(1 / turn);
            AXES.forEach((e, j) => {
              g[d.col + j] = (g[d.col + j] ?? 0) + sl * hingeSlope(x, HINGE_RAD) * unit.dot(jacobianInverse(d.v, e, 1));
            });
          }
        }
      }
    }
    // a smooth spine (line of action): neighbouring spine segments, and neck
    // and head, turn alike, so a bend is shared along the chain instead of
    // taken by one joint. Residual: the turn between neighbours, with
    // derivatives -I and +I (small relative turns)
    const ss = Math.sqrt(W.smooth);
    section = 'smooth spine';
    for (const [a, b] of SMOOTH_PAIRS) {
      const da = dofByBone.get(a);
      const db = dofByBone.get(b);
      if (da === undefined || db === undefined || da.hinge !== null || db.hinge !== null) {
        continue;
      }
      const relq = st.local(a).clone().invert().multiply(st.local(b));
      if (relq.w < 0) {
        relq.set(-relq.x, -relq.y, -relq.z, -relq.w);
      }
      const half = Math.acos(Math.min(1, relq.w));
      const sinHalf = Math.sin(half);
      const scale = sinHalf < 1e-9 ? 2 : (2 * half) / sinHalf;
      const rv = [relq.x * scale, relq.y * scale, relq.z * scale];
      for (let c = 0; c < 3; c++) {
        const g = row(ss * (rv[c] ?? 0));
        if (g !== null) {
          g[da.col + c] = (g[da.col + c] ?? 0) - ss;
          g[db.col + c] = (g[db.col + c] ?? 0) + ss;
        }
      }
    }
    // balance: the centre of mass at least BALANCE_MARGIN inside the soles' hull
    section = 'balance';
    if (balanceHull !== null) {
      const com = new Vector3();
      const parts: { p: Vector3; bone: string; m: number }[] = [];
      let mass = 0;
      for (const seg of MASS_SEGMENTS) {
        const a = st.pointOf(seg.from);
        const b = st.pointOf(seg.to);
        if (a === undefined || b === undefined || !st.has(seg.from)) {
          continue;
        }
        const p = a.clone().lerp(b, seg.at);
        parts.push({ p, bone: seg.from, m: seg.mass });
        com.addScaledVector(p, seg.mass);
        mass += seg.mass;
      }
      com.multiplyScalar(1 / Math.max(mass, 1e-9));
      const near = nearestOnHull(com.x, com.z, balanceHull);
      const x = near.d + BALANCE_MARGIN * s;
      if (x > 0) {
        const sb = Math.sqrt(W.balance);
        const g = row(sb * hinge(x, HINGE_M));
        // the signed distance grows along the outward direction from the hull
        const dir = new Vector3(near.ox, 0, near.oz);
        for (const q of parts) {
          addPoint(g, sb * hingeSlope(x, HINGE_M) * q.m / mass, dir, q.p, q.bone);
        }
      }
    }
    // self-collision
    section = 'self-collision';
    for (const [m, o] of [...legPairs, ...armPairs]) {
      const A = capsuleOf(st, m);
      const B = capsuleOf(st, o);
      if (A === null || B === null) {
        continue;
      }
      const { pa, pb } = closestSegments(A.a, A.b, B.a, B.b);
      const dist = pa.distanceTo(pb);
      const pen = A.r + B.r - COLLISION_MARGIN - dist - (allowance.get(`${m}|${o}`) ?? 0);
      if (pen <= 0) {
        continue;
      }
      const sw = Math.sqrt(W.collision);
      const g = row(sw * hinge(pen, HINGE_M));
      if (dist > 1e-6) {
        const nrm = pa.clone().sub(pb).multiplyScalar(1 / dist);
        const slope = sw * hingeSlope(pen, HINGE_M);
        addPoint(g, -slope, nrm, pa, A.bone);
        addPoint(g, slope, nrm, pb, B.bone);
      }
    }
    // arms and hands out of obstacles and above the floor
    const head = handsOnHead.size > 0 ? capsuleOf(st, 'head') : null;
    section = 'arms out';
    for (const ap of armPoints) {
      const p = ap.at();
      if (p === undefined) {
        continue;
      }
      const sw = Math.sqrt(W.obstacle);
      // props and the floor are contact limits on the skin (above); only
      // the head rule stays here
      // the hand of a palm on the head stays out of the head (the palm
      // itself touches it)
      const side = ap.name.slice(0, 1) as Side;
      if (head !== null && handsOnHead.has(side) && !ap.name.endsWith('palm') && !ap.name.endsWith('elbow') && !ap.name.endsWith('midforearm')) {
        const { pa, pb } = closestSegments(p, p, head.a, head.b);
        const d = pa.distanceTo(pb);
        const pen = ap.r + head.r - d;
        if (pen > 0 && d > 1e-6) {
          const nrm = pa.clone().sub(pb).multiplyScalar(1 / d);
          const slope = sw * hingeSlope(pen, HINGE_M);
          const g = row(sw * hinge(pen, HINGE_M));
          addPoint(g, -slope, nrm, p, ap.bone);
          addPoint(g, slope, nrm, pb, head.bone);
        }
      }
    }
  };

  const cost = (): number => {
    let c = 0;
    for (const v of r) {
      c += v * v;
    }
    return 0.5 * c;
  };

  // ---------------------------------------------------------------- solve
  interface Snapshot { t: Vector3; v: Vector3[] }
  const snapshot = (): Snapshot => ({ t: t.clone(), v: dofs.map((d) => d.v.clone()) });
  const restore = (sn: Snapshot): void => {
    t.copy(sn.t);
    dofs.forEach((d, i) => d.v.copy(sn.v[i] ?? d.v));
  };
  const step = (from: Snapshot, dx: Float64Array, scale: number): void => {
    restore(from);
    if (pelvis) {
      t.x += scale * (dx[0] ?? 0);
      t.y += scale * (dx[1] ?? 0);
      t.z += scale * (dx[2] ?? 0);
    }
    for (const d of dofs) {
      if (d.hinge !== null) {
        d.v.x += scale * (dx[d.col] ?? 0);
        continue;
      }
      const inc = new Vector3(dx[d.col] ?? 0, dx[d.col + 1] ?? 0, dx[d.col + 2] ?? 0).multiplyScalar(scale);
      d.v.copy(rotvec(expmap(d.v).multiply(expmap(inc))));
    }
  };

  refineStats.setupMs = performance.now() - tSetup;
  // the line search weighs the cost, contact limit rows included
  const merit = (): number => cost();
  let lmDamping = DAMPING;
  const updateMultipliers = (): void => {
    const keys = new Set([...alLambda.keys(), ...alLast.keys()]);
    for (const key of keys) {
      const gv = alLast.get(key);
      // capped: a limit that conflicts with a goal (a planted foot beside a
      // chair leg) must not grow without bound and wrench the pose
      // another figure's body pushes a hand less hard than a prop: where the
      // scene overlaps the figures, the reach wins
      const onFigure = shapes[key % 256]?.kind === 'capsule';
      const lam = gv === undefined ? 0 : Math.min(AL_RHO * (onFigure ? FIGURE_MAX_SHIFT : AL_MAX_SHIFT), Math.max(0, (alLambda.get(key) ?? 0) + AL_RHO * gv));
      if (lam > 0) {
        alLambda.set(key, lam);
      } else {
        alLambda.delete(key);
      }
    }
  };

  apply();
  let it = 0;
  let steps = spec.iterations ?? ITERATIONS;
  let polishing = false;
  for (; ; it++) {
    // final check, after the last step: skin still inside something gets a
    // few more steps, the multipliers growing every step
    if (it >= steps) {
      evaluate(false);
      if (!polishing && violation > (0.001 * s) ** 2) {
        polishing = true;
        steps += POLISH_STEPS;
      } else {
        break;
      }
    }
    if (polishing) {
      updateMultipliers();
    }
    if (!polishing && it > 0 && it % AL_EVERY === 0) {
      updateMultipliers();
    }
    evaluate(true);
    const c0 = merit();
    const tAcc = performance.now();
    const A = new Float64Array(n * n);
    const g = new Float64Array(n);
    r.forEach((ri, k) => {
      const jr = J[k];
      if (jr === undefined) {
        return;
      }
      for (let a = 0; a < n; a++) {
        const ja = jr[a] ?? 0;
        if (ja === 0) {
          continue;
        }
        g[a] = (g[a] ?? 0) - ja * ri;
        for (let b = 0; b <= a; b++) {
          A[a * n + b] = (A[a * n + b] ?? 0) + ja * (jr[b] ?? 0);
        }
      }
    });
    for (let a = 0; a < n; a++) {
      for (let b = 0; b < a; b++) {
        A[b * n + a] = A[a * n + b] ?? 0;
      }
      A[a * n + a] = (A[a * n + a] ?? 0) * (1 + lmDamping) + 1e-12;
    }
    refineStats.accMs += performance.now() - tAcc;
    const tFac = performance.now();
    const Lf = cholesky(A, n);
    refineStats.facMs += performance.now() - tFac;
    refineStats.n = n;
    if (Lf === null) {
      break;
    }
    const dx = cholSolve(Lf, g, n);
    // a trust region: no variable moves more than a set amount in one step
    let over = 1;
    for (let a = 0; a < n; a++) {
      const lim = pelvis && a < 3 ? MAX_STEP_POS * s : MAX_STEP_ROT;
      over = Math.max(over, Math.abs(dx[a] ?? 0) / lim);
    }
    if (over > 1) {
      for (let a = 0; a < n; a++) {
        dx[a] = (dx[a] ?? 0) / over;
      }
    }
    const v0 = violation;
    // halve the step until the cost (with skin inside shapes) does not increase
    const from = snapshot();
    let accepted = false;
    for (let k = 0, scale = 1; k < LINE_SEARCH_HALVINGS; k++, scale *= 0.5) {
      step(from, dx, scale);
      apply();
      evaluate(false);
      // while polishing, a step must not push skin further inside
      const feasibleEnough = !polishing || violation <= Math.max(v0, (0.0005 * s) ** 2);
      if (merit() <= c0 && feasibleEnough) {
        accepted = true;
        break;
      }
    }
    if (!accepted) {
      // Levenberg-Marquardt: a shorter, more gradient-like step next time
      restore(from);
      apply();
      lmDamping *= 10;
      if (lmDamping > 1e4) {
        break;
      }
    } else {
      lmDamping = Math.max(DAMPING, lmDamping / 3);
      // converged: the step barely helped and no skin is inside anything
      if (c0 - merit() < CONVERGED * Math.max(c0, 1) && violation < (0.0005 * s) ** 2) {
        it++;
        break;
      }
    }
  }
  // the final reading weighs the pose with the plain prior, so that solves
  // with and without a held roll compare
  rollHeld = false;
  evaluate(false);
  refineStats.iterations = it;
  refineStats.rows = r.length;
  refineStats.cost = cost();
  refineStats.violation = violation;
  // the cost without the skin limits' rows, whose size follows their
  // multipliers, and with skin left inside a shape as a stiff penalty (a
  // millimetre costs a prior unit): comparable between solves
  let objective = 0;
  r.forEach((v, i) => {
    if (rowSection[i] !== 'shapes') {
      objective += 0.5 * v * v;
    }
  });
  refineStats.objective = objective + 0.5 * violation / (0.001 * s) ** 2;
  refineStats.limits = alLast.size;
}
