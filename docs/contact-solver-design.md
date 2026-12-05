# Proposal: one smooth full-body solve for contact

Status: phases 1 to 3 are implemented (`src/pose/fullBody.ts`; see "Phase
1 as built", "Phase 2 as built" and "Phase 3 as built" at the end, which
also list where they differ from this plan). Phase 4 (balance) is
implemented as part of [natural-pose-design.md](natural-pose-design.md),
and contact with props and other figures as
[environment-contact-design.md](environment-contact-design.md), which
replaced this design's hinge penalties for obstacles and the floor with
contact limits on the skin. The sections in between describe the design
and the prototype it was tested with.

## Summary

The pose solver (`src/pose/solve.ts`) is a chain of stages: two-bone IK for
reaches, grounding by the lowest foot, a pelvis drop taken as the largest
any leg needs, two-bone IK per leg, capsule pushes, then hand IK. Each stage
works alone, and many contain a `min`, `max` or clamp. Near full extension,
two-bone IK turns millimetres of pelvis motion into degrees of knee bend.
So whenever one of those operators switches (the lowest foot changes, a
foot's plant weight drops over 1 cm, a reach hits its clamp), the
nearly straight stance knee jumps. That is the "knee bump". Constants added
to tame individual bumps (`PELVIS_RANGE`, `TOE_OFF_RANGE`,
`MAX_EXTENSION_RATIO`, the landing gate on hip flexion) each fix one moment
of one gait.

The proposal replaces stages 2 to 6 with a single damped least-squares solve
over the pelvis, spine, arms and legs. The pose's joint angles become a
prior (each joint is cheap or expensive to move away from them). Each goal
becomes a smooth residual:

- feet on their surfaces;
- palms on targets;
- limbs apart;
- arms and hands out of props and the floor;
- joints within their limits.

Every input to the solve is a smooth function of the pose, and the solve
runs a fixed number of Gauss-Newton steps from the same start. So the result
is a smooth function of the pose, by construction rather than by tuning.

The same mechanism also covers the requests the staged solver cannot meet:

- bending at the waist to reach a table;
- a foot standing level on a step;
- hands that stay on, not in, tables and walls;
- fingers laid on a surface.

A prototype of this design, run on 41 figures (5 body presets of the human
figure and all 36 bundled rigged models), removes most of the knee bumps. It keeps the
soles in contact, and it meets the environment cases the current solver
misses (results below).

## What goes wrong now

### Measurements

These come from a harness in `scratch/contact-eval/` (gitignored). It loads
every figure in Node, samples each gait at 200 phases, and measures the
deformed skin. It is described under "How the results were measured".

Knee bump is the largest second difference of the solved knee angle between
neighbouring samples (0.5% of a stride apart), minus what the animated knee
curve itself has at that point. A smooth solve scores close to 0. The
animated curves themselves have second differences under 0.5 degrees.

Current solver, adult male human figure:

| Gait | Knee bump (deg) | Pelvis jerk (mm) | Mean deviation from animated knee (deg) |
| --- | --- | --- | --- |
| walk | 2.5 | 2.7 | 1.7 |
| sneak | 9.1 | 5.1 | 0.5 |
| high_heels_walk | 8.5 | 5.4 | 0.4 |
| sprint | 3.7 | 6.4 | 0.4 |

Over all figures, the worst bumps are 7 to 10 degrees, at heel strike and
toe-off, on every rig family.

The right knee of the adult female figure, walking, at the left foot's
toe-off:

| Phase | Animated | Current | Prototype |
| --- | --- | --- | --- |
| 0.534 | 9.6 | 6.8 | 9.6 |
| 0.538 | 10.3 | 10.5 | 10.3 |
| 0.542 | 10.9 | 12.9 | 10.9 |
| 0.546 | 11.5 | 11.4 | 11.5 |
| 0.550 | 12.0 | 12.5 | 12.0 |

At 0.540 the left foot's plant weight falls from 0.68 to 0 within one sample
(`TOE_OFF_RANGE` is 1 cm). The pelvis dips 2 mm and rises 3 mm, and the
stance knee, about 8 degrees from straight, takes that up as a 6 degree
spike.

### Where the jumps come from

Operators in the solve path that are continuous but not smooth, or that
switch:

- grounding by the lowest planted foot: `Math.min` (`solve.ts:1434`);
- the pelvis drop as the largest any leg needs: `Math.max(drop, ...)`
  (`solve.ts:901`);
- the clamp of a leg target to its allowed extension (`solve.ts:922`);
- lifting a foot out of the floor: `max(0, depth)` (`solve.ts:937`);
- plant weights fading over 1 cm for toe-off and landing feet and 5 cm
  otherwise (`solve.ts:837`, `846`). That is a near-step as the foot lifts;
- capsule pushes applied in sequence for a fixed number of rounds
  (`resolveCollisions`). Which pair pushes first changes with the pose;
- the skin-measurement loop in `src/rig/posing.ts`, which stops after a
  varying number of passes.

Each of these is fed into analytic two-bone IK. Near full extension the knee
angle moves with the square root of the remaining leg length, so its slope
is unbounded there. This is the "knee pop" that engines treat with soft IK.

### What the staged solver cannot do

Environment cases measured on the deformed skin:

| Case | Current solver (typical, all figures) |
| --- | --- |
| Palm on a table 40 cm in front (table top at 0.75 of standing height) | misses by 7 to 23 cm: only the arm moves, the torso never bends |
| Palm on a lower table | misses by 16 to 36 cm |
| Hand on the floor from a crouch | misses by 8 to 40 cm |
| Palm on a wall | hand skin 2 to 59 mm inside the wall |
| Foot on a 25 cm step | sole 5 to 25 mm inside the step, tilted 5 to 11 degrees |

There is one support height for both feet (`supportUnder` returns one
`floorY`). Props are not obstacles for the arms. Hands, knees and seat in
kneeling, sitting or plank poses are not contacts: those poses rest on
their lowest landmark.

## How engines and research handle it

These sources were gathered for this proposal. The ones read directly are
linked.

- **Soft IK.** Andy Nicholas's curve is the standard fix for the knee pop.
  Past a soft distance `dA = (L1 + L2) - dSoft`, the solver uses the
  effective distance `dA + dSoft * (1 - exp(-(x - dA) / dSoft))`. That curve
  is C1 and never reaches full extension. Unreal's Leg IK node exposes it as
  `SoftPercentLength` (about 0.97 recommended to prevent knee popping) and
  `SoftAlpha`. Unity's humanoid uses a 5% leg stretch for the same purpose.
  Kovar, Schreiner and Gleicher (Footskate Cleanup, SCA 2002) allow small
  leg-length changes against knee popping.
  [Toolchefs softIkSolver](https://github.com/Toolchefs/softIkSolver),
  [AnimNode_LegIK](https://dev.epicgames.com/documentation/en-us/unreal-engine/python-api/class/AnimNode_LegIK),
  [Footskate Cleanup](https://research.cs.wisc.edu/graphics/Gallery/kovar.vol/Cleanup/)
- **Foot placement in engines.** Unreal's Foot Placement node and Final IK's
  Grounder do choose the pelvis from the planted feet by rules (interval
  limits per leg, or the lowest and highest foot). But they make the result
  smooth over time with springs (`bEnableInterpolation`, `pelvisSpeed`).
  Epic's docs recommend pelvis interpolation "to smooth out the swap between
  what's considered the 'planted' leg". A posing tool that scrubs a phase
  has no time history, so that fix does not apply here.
  [EPelvisHeightMode](https://dev.epicgames.com/documentation/unreal-engine/API/Plugins/AnimationWarpingRuntime/EPelvisHeightMode),
  [Final IK Grounder](http://www.root-motion.com/finalikdox/html/page9.html)
- **Full-body IK in engines.** Unreal's Full Body IK (position based IK) and
  Final IK's FullBodyBipedIK solve every effector together. They have
  per-bone stiffness, preferred angles, effector strength and a fixed
  iteration count, and can start from the input pose.
  [Unreal Full Body IK](https://dev.epicgames.com/documentation/en-us/unreal-engine/control-rig-full-body-ik-in-unreal-engine),
  [FullBodyBipedIK](http://www.root-motion.com/finalikdox/html/page8.html)
- **Optimization-based IK.** Damped least squares (Buss) bounds joint motion
  near singularities such as a straight knee. Robotics IK libraries (mink on
  MuJoCo, pink on Pinocchio) write every goal as a weighted cost. Their
  posture task is a pose prior, and collisions and joint limits are
  inequalities. Mansard, Khatib and Kheddar (IEEE T-RO 2009) show how to
  switch constraints in and out continuously.
  [Buss, IK survey](https://mathweb.ucsd.edu/~sbuss/ResearchWeb/ikmethods/iksurvey.pdf),
  [mink limits](https://kevinzakka.github.io/mink/api/limits.html),
  [Mansard et al. 2009](https://hal-lirmm.ccsd.cnrs.fr/lirmm-00798676)

The proposal follows the last two. It is a posture-regularized,
damped least-squares solve with smooth one-sided penalties for inequalities.
That is the form whose solution is a continuous function of its inputs,
which is what scrubbing needs. Soft IK is what such a solve does by itself
near a singular knee. The damping and the prior make a straight knee
expensive to move, and the pelvis and the other joints take up the
difference.

## The proposed solver

### Order of work

1. **Pose to joint rotations**, unchanged (`setLocalRotations`). This is the
   prior centre.
2. **Contact planning**, smooth in the pose:
   - feet: the existing foot planner (`planFoot`, `orientPlanted`,
     `ballPivot`, foot roll) gives each free foot its plant weight `w`,
     planted orientation and planted ankle;
   - grounding: the body's height is set by a smooth minimum (log-sum-exp,
     width 4 mm) of the planted soles, in place of `min`;
   - a foot reaching a surface (a step) gets a level, planted goal on that
     surface;
   - a hand reaching a point starts from the existing analytic arm IK
     (elbow pole rules unchanged). That pose becomes the arm's prior centre;
   - a palm pressed on an outside surface takes the `flat` hand shape.
3. **One full-body solve** (below).
4. **Look-at**, unchanged.
5. **Skin correction**, unchanged at first (`posing.ts`). A later phase
   replaces it with skin samples (see Phases).

### Variables

Each variable is scaled by its prior, so the prior residual is the
variable itself.

| Variable | Count | Prior (cost 1 at) |
| --- | --- | --- |
| pelvis translation (standing and gaits) | 3 | 3 cm sideways and forward, 2 cm up and down |
| pelvis rotation (standing and gaits) | 3 | 6 deg |
| spine, spine_mid, chest | 3 each | 8 deg each |
| thigh / shin (hinge) / foot | 3 / 1 / 3 per leg | 8 / 8 / 12 deg |
| upper arm / forearm (hinge) / hand | 3 / 1 / 3 per arm | 20 / 20 / 15 deg |
| thumb base, first finger joints | 3 + 4 per hand, only for a hand touching the environment | 25 deg |

Rotations are applied as `L = L_prior * exp(delta)` in the bone's own frame.
That is about 45 variables in a standing pose.

### Residuals

Weights are written as the error that costs as much as the whole prior unit:

- **Planted feet:** the ankle goes to the planted ankle blended from the
  animated one by `w`, weighted by `w` (0.5 mm). The foot keeps its planted
  world orientation, weighted by `w` (1 deg). A foot still in the air but
  turning toward the floor has its blended orientation set as the ankle's
  own prior centre, so only the ankle turns. Before this change the turn
  was spread over the thigh and shin, which lifted the foot.
- **Soles above their surface:** heel, ball and toe tip, one-sided (0.5 mm).
- **Hand reaches:** palm on the target, 12 mm off the surface along its
  normal (1 mm). Palm facing into the surface (3 deg). Self-reaches (a hand
  on the chin) follow the target landmark as the body moves.
- **Joint limits:** knee and elbow from 2 deg to their maximum, one-sided
  (0.5 deg).
- **Self-collision:** the existing capsule pairs, one-sided (1 mm). A pair
  of leg shapes may overlap as much as it does in the animated pose or at
  rest, whichever is more. The solve keeps legs from going further into each
  other, but does not push apart legs the animation already overlaps (see
  below).
- **Obstacles:** points along the forearm and hand, and the finger joints
  and tips, outside each obstacle box by their radius, one-sided (1 mm). The
  floor is always an obstacle.

The one-sided penalty is a hinge with a short quadratic start: 0 when
satisfied, `x^2 / (2 tau)` up to `tau` (0.1 mm or 0.1 deg), then linear. It
is continuous with its slope. A softplus was tried first. It costs
`0.7 tau` at the boundary, so a resting sole was pushed 0.4 mm off the floor
and Gauss-Newton crawled.

### Solving

- Levenberg-Marquardt: Gauss-Newton with Marquardt damping (1e-3) and
  backtracking. The prototype takes the Jacobian by forward differences.
- **Fixed iteration count** (8), always starting from the prior. A fixed
  number of smooth steps from a fixed start is a smooth function of the
  input. A tolerance test makes the step count jump between neighbouring
  phases. Near a straight knee the last iterations only trade pelvis
  position against knee bend by fractions of a millimetre. Engines use a
  fixed count for the same reason: Unreal's position based IK and Final IK
  both have an `Iterations` setting.
- Nothing in the path is a `min`, `max`, clamp or branch on the pose, except
  the analytic arm IK used as a starting point.

### Self-intersection the animation already has

With rigs whose capsules are measured over loose clothing (most Rocketbox
and Mixamo models), the gait tables pass the swing leg through the stance
leg. Michelle's sneak reaches a collision cost of 25,600 (centimetres of
overlap) before the solver has moved anything. Asking the solve to push the
legs apart from there failed in every form tried:

- with a stiff penalty, Gauss-Newton's first steps were large and landed in
  different basins from one phase to the next. The swing leg went around in
  front, or the pelvis dropped 45 mm with both knees bent. Knee jumps of up
  to 58 degrees resulted;
- softer leg-on-leg penalties (5 to 10 mm) reduced this to 5 to 14 degrees;
- measuring the gap sideways in the pelvis frame removed the branch choice,
  but underestimated the gap for legs passing front to back and pushed them
  far apart;
- spheres along each capsule (smooth distances, as in CHOMP) changed
  little and cost five times as much;
- stiffening a planted leg by its plant weight (so the swinging leg yields,
  as the current pushes do) helped most figures. It still left 7 degree
  jumps on Michelle.

What worked is to separate the two jobs. The contact solve only must not
make leg overlap worse: each leg pair's allowance is its overlap in the
starting (animated) pose. The constraint then starts satisfied, and there
is nothing to choose. Repairing overlap the animation itself has (a heavy
body whose thighs meet in a stride) becomes an explicit step that adjusts
the prior before the solve, for example by turning the legs out at the hips
by an amount that is smooth in the overlap. The current solver's crossed-feet
slide is one such repair. The prototype does not have this step yet.

### Changes to the solver input

- `obstacles`: boxes in character space. The viewport would build them from
  props (table, box, step, bench, chair seat and back, wall). Oriented boxes
  are needed for turned props; the prototype uses axis-aligned ones.
- Per-foot surfaces: the height under each foot from the props under it,
  not one `floorY` per figure. A foot over a step stands on the step.
- Supports become contacts (phase 2): `support(knees)`, `support(hands)`,
  `support(seat)` and `support(back)` add contact goals for those body
  parts. They replace the "lowest point" ground mode.

### What it removes

From `solve.ts`:

- `plantStandingFeet` and its pelvis rule;
- `PELVIS_RANGE`, `TOE_OFF_RANGE`, `MAX_EXTENSION_RATIO` and the landing
  gate;
- `resolveCollisions`, `pushLimb` and `pushBlended`;
- the palm re-seating after arm collisions.

Later, `plantFeet`, `restFootOnFloor` and `bendKneeToFloor` go too, once
supports are contacts.

The foot planner (`planFoot`, roll, ball pivot) stays. It decides where a
foot should be, which is the part that works.

## Prototype results

41 figures: 5 body presets of the human figure (adult_male, adult_female,
child, chibi, heavy_male) and all 36 rigged models. Gaits are sampled at 200 phases. Both
solvers run inside the same skin-correction loop. Each cell gives the
median and the worst over figures.

Knee bump (degrees; a smooth solve is near 0):

| Gait | Current | Prototype |
| --- | --- | --- |
| walk | 3.1 / 8.1 | 1.2 / 2.3 |
| run | 2.7 / 5.4 | 0.3 / 2.1 |
| sprint | 4.6 / 6.4 | 0.5 / 1.5 |
| sneak | 6.0 / 10.2 | 1.1 / 8.2 |
| high_heels_walk | 6.6 / 9.6 | 1.5 / 5.5 |
| heel_walk | 3.9 / 7.5 | 2.7 / 3.9 |

The worst prototype cases are the two VRM anime models in sneak and
high-heels walk (5 to 8 degrees). Every other figure is at or below 3.9.

Other gait measures (median / worst):

| Measure | Current | Prototype |
| --- | --- | --- |
| Pelvis jerk, walk (mm) | 3.6 / 5.2 | 1.3 / 2.9 |
| Pelvis jerk, sprint (mm) | 9.8 / 13.9 | 5.0 / 7.6 |
| Deviation from the animated knee, walk (deg) | 2.1 / 4.1 | 0.4 / 0.6 |
| Deviation from the animated knee, sneak (deg) | 1.8 / 8.5 | 0.3 / 1.2 |
| Stance contact, walk (mm) | 0.0 / 1.5 | 0.4 / 2.6 |
| Sole below the floor, all gaits (mm, worst) | 11.0 | 8.7 |

The worst contact and sink values are the same models in both solvers
(xbot and the anime models). They come from those models' skin, not from
the solve.

Static poses (standing, tiptoe, crouch, squat, kneeling, sitting, lying,
plank, hand to chin, hands to face) keep their contact within 1 mm of the
current solver. A few rigs have large errors when kneeling or lying
(woman_abaya 135 mm, man_thobe 93 mm), identical in both solvers. Hand
reaches to the body's own landmarks land closer: worst 86 mm against
223 mm when kneeling, and 74 mm against 154 mm when sitting on the floor.

Environment cases (median / worst over figures, mm):

| Case | Gap, current | Gap, prototype | Penetration, current | Penetration, prototype |
| --- | --- | --- | --- | --- |
| Palm on a table | 106 / 231 | 6 / 43 | 0 / 17 | 6 / 43 |
| Palm on a low table | 224 / 358 | 7 / 42 | 0 / 0 | 7 / 42 |
| Palm on a wall | 12 / 43 | 12 / 13 | 39 / 75 | 7 / 45 |
| Reaching over a table edge | 204 / 327 | 1 / 33 | 0 / 0 | 2 / 89 |
| Hand on the floor from a crouch | 254 / 407 | 6 / 38 | 0 / 0 | 6 / 38 |
| Foot on a step | 12 / 25 | 3 / 6 | 12 / 23 | 3 / 6 |

The current solver shows little penetration in the table and floor cases
only because its hand never gets there. A foot on a step is tilted 7
degrees (median; worst 11) with the current solver and at most 1 degree with
the prototype.

The worst prototype penetrations are man_thobe (about 43 mm: its long
sleeves are skinned to the hand) and lowpoly_woman reaching over the table
(89 mm: its hands have no finger bones to lift).

Time, median over figures and gaits, including the skin loop: 1.4 ms
current, 25.7 ms prototype. See Speed under Known issues.

## Known issues and open questions

- **Landing ramp.** A swing foot starts being drawn to the floor 5 cm above
  it (`PLANT_RANGE`). With the optimizer this is a smooth ramp, not a spike.
  But it bends the landing knee up to 5 degrees less than animated over
  about 3% of the stride. A smaller range makes the ramp shorter and
  steeper. The range trades drag against abruptness, and is a tuning
  choice.
- **Remaining bumps on the anime models.** The two VRM models still jump 5
  to 8 degrees in the sneak and high-heels walk (8.4 with the current
  solver). They have not been traced yet.
- **Plank, kneeling, sitting on the floor.** The prototype keeps the old
  "lowest point" grounding for these, and in them the pelvis does not take
  part in the solve. Letting the pelvis turn there put a sitting child's
  seat 20 mm into the floor, because nothing held the seat on it. They
  match the current solver now, but their hands, knees and seat are still
  not contacts. Phase 2 (supports as contacts) is the fix.
- **Thumb.** In the `flat` shape the thumb hangs below the palm. The
  prototype lets the solver move the thumb base and first finger joints
  when a hand touches something. A palm-on-surface hand shape may still
  read better.
- **Balance.** There is no centre-of-mass goal. A figure reaching far
  forward bends at the waist with its feet planted, but its hips do not
  shift back. A low-weight residual keeping the horizontal centre of mass
  over the support polygon is a standard addition (Boulic et al.).
- **Speed.** Measured without the skin loop (adult male, 100 phases): the
  current solver takes 0.18 ms per solve and the prototype 5.5 to 8.3 ms.
  Almost all of that is the numeric Jacobian: about 370 residual evaluations
  per solve at about 17 microseconds each. Analytic Jacobians are simple
  here: for a rotation about axis `a` at a joint `o`, a point `p` below it
  moves by `a x (p - o)`. They need one evaluation per iteration plus the
  cross products. With the 45 x 45 Cholesky solve (about 30 microseconds),
  that is an estimated 0.5 ms per solve, three times the current solver.
  This estimate is not yet measured; phase 1 has to confirm it.
- **Authored self-intersection.** Since leg pairs may keep the overlap the
  animation has, crossed feet in a standing pose are no longer slid apart,
  and a heavy body's thighs can meet in a stride. Phase 1 needs the pre-solve
  repair step described above, with its own gate (no visible leg overlap on
  the heavy and child presets).
- **Arm starting pose.** Reaching arms start from the analytic IK with its
  elbow rules, and the solver refines from there. Large reaches that need
  the torso can leave the elbow where those rules put it.

## Phases

Each phase ends with the harness run on all figures, compared with the
previous phase.

1. **Core solver.** A new `src/pose/fullBody.ts` with analytic Jacobians,
   the residuals above and the fixed iteration count. `solvePose` uses it
   for standing and gait poses and for all hand reaches. Obstacles from
   props and per-foot surfaces come from the viewport. Overlap the
   animation already has is repaired in the prior before the solve. The old
   leg, collision and arm stages are deleted. Gate: knee bump under 1.5 degrees on every
   figure, stance contact within 0.5 mm, environment cases within 10 mm,
   solve time under 1 ms without the skin loop.
2. **Supports as contacts.** Knees, hands, seat, back and front become
   contact goals with their own landmarks. This removes the "lowest" and
   "seat" ground modes and the resting-foot code. Gate: static poses within
   3 mm of their surfaces, no change to the gaits.
3. **Skin samples.** A few sole, palm and seat vertices per rig are sampled
   at load, in their bones' frames, and used directly as contact points.
   This replaces the iterative skin measurement in `posing.ts`. Under linear
   blend skinning a vertex moves with its weighted bones, so the samples can
   be evaluated in closed form.
4. **Optional:** a balance (centre of mass) goal, then
   `docs/posing-and-contact.md` rewritten for the new solver.

## How the results were measured

`scratch/contact-eval/` is gitignored and not part of the repository.

- `load.ts` loads every figure in Node (the human figure by body preset and
  every model in `public/models/manifest.json`), as the catalog does.
- `metrics.ts` holds the gait, static and environment metrics. Contact and
  penetration are measured on the deformed skin.
- `run.ts [current|proto] [all|human|ids] [N]` prints a table and writes
  JSON to `results/`.
- `trace.ts` and `curve.ts` print a gait around a phase.
- `solvers/protoSolve.ts` is a copy of `solve.ts` with the full-body solve.
  `solvers/optimize.ts` is the least-squares core, and `solvers/proto.ts`
  wraps it in the skin-correction loop. With phase 1 in `src/`, `run.ts
  current` measures the new solver; `results/baseline-old-all.json` keeps
  the staged solver's numbers for comparison.

## Phase 1 as built

Files:

- `src/pose/fullBody.ts`: the full-body solve, with analytic Jacobians;
- `src/pose/poseState.ts` and `src/pose/collision.ts`: the pose state and
  the capsule geometry, moved out of `solve.ts`;
- `src/pose/solve.ts`: the staged solver, with the leg planting, pelvis
  rule, arm collision stage and palm re-seating removed, and the overlap
  repair, per-foot surfaces and goals for the refinement added;
- `src/render/environment.ts`: `propParts`, the solid boxes of each prop,
  used both to draw it and as obstacles and surfaces;
- `src/render/viewport.ts`: passes nearby prop parts to the solver;
- `src/rig/posing.ts`: the skin measurement of standing feet (below).

Where it differs from the plan above:

- **Seated, kneeling and lying poses** still resolve leg collisions with
  the old pushes, since their legs are not in the solve until phase 2.
- **`TOE_OFF_RANGE` stays.** It is part of the foot planner (a trailing foot
  at its ball pivot limit lets go of the floor over 1 cm), not the pelvis
  rule.
- **The skin measurement interacted with the solve** in three ways the
  prototype did not show:
  - a standing foot's offset raised its target, and the body was lifted
    inside the solve. A landing foot, held at its animated height, then
    stretched its leg: a 7 to 8 degree knee jump on the anime models. The
    grounding now includes each foot's offset;
  - the offset also moved the plant weight, which changed the pose measured
    next, so a landing foot's weight went up and down again between passes.
    The plant weight is now taken from the height without the offset;
  - re-measuring a landing foot's offset in full every pass oscillated.
    Later passes now move it by the square of the plant weight, so planted
    feet still converge (Michelle's crouch was 4.7 mm into the floor
    without it) and moving feet barely change.
- **A palm on a surface keeps its hand on the surface's outer side.** In the
  app, a palm on a table's top centre ended under the 4 cm table top: a
  point inside a thin box is pushed out of its nearest face, which can be
  the underside.
- **Per-foot surfaces** are box, step and bench tops no higher than 30% of
  the figure's height. The body is grounded on the figure's own floor and
  the raised foot's leg bends to reach the step, as engines lower the
  pelvis to the lowest foot.
- **`docs/posing-and-contact.md`** is already updated for the new solver
  (part of phase 4).

Against the phase 1 gate (41 figures, 6 gaits, 200 phases each):

| Gate | Result |
| --- | --- |
| Knee bump under 1.5 degrees on every figure | Not met: median 0.2 to 1.3 per gait, but 24 of 246 runs exceed 1.5, worst 3.4 (the low-poly models' sneak, whose feet strike within 1% of a stride, and Michelle's walk). The staged solver: median 2.7 to 6.6, worst 10.2 |
| Stance contact within 0.5 mm | Met for most; worst 0.9 mm (heel walk). Staged solver: worst 8 mm |
| Environment cases within 10 mm | Met at the median (2 to 12 mm); exceptions are sleeves skinned to the hand (man_thobe, 45 mm), hands without finger bones (lowpoly_woman, 89 mm reaching over a table) and mannequiny (28 mm) |
| Solve under 1 ms without the skin loop | Borderline: 0.6 to 1.1 ms (staged solver 0.2 ms); 2 to 4 ms with the skin loop |

Open items carried to later phases:

- the landing ramp: a swing foot is drawn to the floor from 5 cm up, which
  for very fast foot strikes is the remaining knee bump;
- the skin loop, a source of every interaction above, is what phase 3
  replaces;
- sleeves and robes measured as hand or foot skin (man_thobe,
  woman_abaya) need contact samples that skip loose cloth (phase 3).

## Phase 2 as built

The pose's supports now reach the solver (`SolveInput.supports`, from the
viewport and the pose thumbnails). Every pose solves the pelvis and legs in
the full-body solve. A body resting on anything besides its feet is
grounded on those parts, and each is a contact goal: the smooth minimum of
its points held on its surface.

| Support | Points | Surface |
| --- | --- | --- |
| seat | seat | the chair seat when the pose sits on one, else the floor |
| a knee | the front of the knee | the floor |
| a hand | the palm, as a palm flat on the floor | the floor |
| back | back, lower back, back of the head | the floor |
| front | chest, belly | the floor |

How the rest of the body is handled:

- **Resting feet.** A foot on its sole is planned like a standing foot.
  Any other foot rests the lowest of its points on the floor: heel, ball,
  toe tip, and three new hidden landmarks (the top of the instep and the
  outer and inner edges, which a kneeling or cross-legged foot lies on).
  - On the floor, a foot the pose declares as a support is held fully.
  - On a chair, a foot rests by its height (fully up to 8% of the figure's
    height, not at all from 15%), so a short figure's feet dangle instead
    of pulling the body off the seat.
  - Resting feet are held at 2 mm, the parts the body rests on at 0.5 mm.
- **Landmarks above the floor.** A body resting on the floor keeps every
  landmark above `floor + min(0, body correction)`. The points of a foot
  with its own contact are left out of this rule.
- **Removed.** The "lowest point" grounding and the resting-foot routines
  (`plantFeet`, `restFootOnFloor`, `bendKneeToFloor`) are gone, and so are
  the collision pushes (`resolveCollisions`, `pushLimb`).

Where it differs from the plan above:

- **Supports from a ground mode.** A caller that gives no supports gets
  them from its ground mode. For 'lowest', that means the parts within 3 cm
  of the lowest one.
- **The skin measurement needed three changes:**
  - The measured regions now follow the supports. A plank was corrected by
    its chest, so its hands went into the floor while its body floated.
  - The body correction is damped after its first pass. A kneeling
    soldier's gear made it swing back and forth.
  - The landmark rule takes the lower of the floor and `floor +
    correction`. Applying a positive correction (a soldier's knee pads) to
    every landmark held the other foot up. Ignoring a negative one (a seat
    landmark outside the skin) let the correction run away to 11 cm.
- **The finger fix the user reported** (the "Two people talking" example).
  Mia's right hand, reaching a point 3 cm above the table, had a pinky
  folded to 111 degrees and the other fingers straight. Phase 1 had made
  the fingers solver variables without ranges, and her relaxed fingers
  started inside the table top. Two changes:
  - The knuckles now bend only from 15 degrees back to 95, and the thumb's
    base turns at most 35 degrees.
  - A hand target within 4 cm of a prop's surface or the floor rests on it,
    palm flat.
  Her hand now lies flat on the table, its fingers bent 7 to 11 degrees.

Against the phase 2 gate, figures (out of 41) whose contact skin is within
3 mm of the surface:

| Pose | Staged solver | Phase 2 |
| --- | --- | --- |
| crouch, squat | 41 | 41 |
| kneel (one knee) | 33 | 39 |
| kneel_both | 32 | 37 |
| sit_chair | 38 | 38 |
| sit_ground | 33 | 35 |
| lie_back | 32 | 32 |
| plank | 33 | 39 |
| sit_hug_knees | not measured | 27 |
| lie_front | not measured | 25 |

Medians are 0.0 to 0.6 mm. Gaits are unchanged from phase 1. The gate
("within 3 mm") is met for the human figure and most models. The exceptions
are models whose measured skin is cloth or gear:

- robes on woman_abaya and man_thobe (up to 18 cm while kneeling);
- the tool belt and gear on construction_worker, police_officer and
  soldier while sitting hugging the knees;
- the head and robes of the robed figures lying face down.

These and the remaining head offsets need per-part contact samples from the
skin, which is phase 3.

## Phase 3 as built

Contacts are placed with samples of the rig's own skin, which the solver
skins itself. The skin-correction loop in `src/rig/posing.ts` is gone:
`solveOnRig` is one solve and one apply.

- **Samples.** `analyzeSkin` (`src/rig/rig.ts`) keeps vertices by region
  in `RigData.skin`, thinned on a voxel grid scaled by the figure's height:
  feet 6 mm, hands 12 mm, seat 15 mm, the rest of the body 25 mm. Each
  sample stores its canonical bones, weights, and its offset from each
  bone's rest joint.
- **Skinning in the solver.** `PoseState.skinPoint(i)` is the weighted sum
  of `P(b) + R(b) C(b) * local`. Rotations are cached per pose and cleared
  by `fk()`. The Jacobian moves a sample with its main bone.
- **Half-joint helpers** (bones that turn by half their joint) are skinned
  exactly. Their turn is `D(parent) G slerp(I, D(parent)^-1 D(child), 0.5)
  G^-1`, with `G` the helper's rest rotation relative to the child's, about
  a pivot that moves with the parent.
- **Garment cloth** (vertices weighted more than 25% to skirt bones) is
  left out of every region. A part a robe covers entirely has no samples
  and falls back to its landmarks.
- **Uses:** foot planting and grounding (the lowest foot samples), the
  resting contacts (seat samples, and body samples within 7 to 15 cm of a
  knee, back or front landmark, chosen once in the zero pose), and the
  floor under a resting body.

Where it differs from the plan above:

- **Smooth minimum.** A log-sum-exp minimum sits below the lowest point by
  its width times the log of the count: about a centimetre over the hundreds
  of samples of a flat sole. Contacts use a softmax-weighted mean instead,
  which stays within a width of the lowest sample however many lie near it.
- **Iterations.** A body resting on something takes 20 steps, a standing one
  8. A kneeling figure (michelle) had not converged in 8.
- **Floor under a resting body.** Every sample of the body, seat, hands and
  feet stays above the floor, at the same weight as a contact.
  - The first version checked only samples that started within 30 cm of the
    floor, and left the feet out. A short-armed figure hugging its shins
    (basic_female) folded its head 31 mm into the floor, and a cross-legged
    foot (lowpoly_woman) went in 26 mm.
  - Samples are now grouped by their main bone. A group is checked at every
    evaluation when its bone comes within reach of the floor: its samples'
    largest distance from the joint, plus 10% of the height for blending.
  - A stiffer floor weight (0.1 to 0.3 mm against a contact's 0.5) made the
    damped solve stall within a few steps, missing the floor and the
    reaches by up to 20 cm, so the weights stay equal.
- **Leo's hand on his face** (the cafe scene, reported by the user). A hand
  reaching a head landmark now keeps its wrist, finger joints and
  fingertips out of the head's capsule, and its thumb base and first finger
  joints are solved. The head also turns toward its look target before the
  hands reach, and the gaze is held in the full-body solve. Before, the head
  turned after the reach, carrying the face into the hand.

Results on all 41 figures (`results/phase3c-all.json`):

| Pose | Within 3 mm | Median (mm) | Worst (mm) |
| --- | --- | --- | --- |
| stand, tiptoe, crouch, squat | 41 each | 0.1 to 0.3 | 1.9 |
| kneel | 41 | 0.3 | 2.0 |
| kneel_both | 40 | 0.3 | 3.2 |
| sit_chair | 40 of 40 measured | 0.3 | 1.1 |
| sit_ground | 40 | 0.6 | 6.5 |
| sit_hug_knees | 40 | 0.3 | 4.5 |
| lie_back | 41 | 0.3 | 0.8 |
| lie_front | 41 | 0.3 | 2.9 |
| plank | 41 | 0.5 | 2.3 |

- **The robes and gear outliers of phase 2 are gone.** Kneeling robes were
  up to 18 cm off; woman_abaya now kneels within 0.3 mm.
- **sit_chair, man_thobe.** Not measured: its seat has no samples, being
  all robe.
- **sit_ground, soldier_modern, 6.5 mm.** A thigh goes into the floor while
  the seat floats 19 mm. The pose is cross-legged, each foot under the
  other thigh, and the bulky leg capsules hold the legs apart. Without leg
  collisions the seat reaches the floor.
- **Gaits.** Knee bump and pelvis jerk are unchanged from phase 2. Soles in
  stance are within 1.5 mm of the floor; phase 2 had 0.4 mm, measured and
  corrected on the mesh itself. The worst sink, 7.8 mm, is woman_abaya's
  robe hem in the sprint, which the harness counts as foot skin.
- **Time.** Median 1.6 ms per solve (phase 2 with its loop, 2.5 ms).
