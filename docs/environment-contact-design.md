# Proposal: contact with props and the environment

Status: implemented (`src/pose/fullBody.ts`, contact limits). It was
prototyped outside `src/` first ("Prototype results" at the end records
those measurements and where the prototype differs from the design below)
and integrated with the natural-posture work of
[natural-pose-design.md](natural-pose-design.md). It answers how
engines and other software keep characters out of props and the
environment, and how a hand that meets a surface rests on it while the
posture adjusts, and picks a pathway for this solver. Steps 1 and 2 of
`solver-review.md` ("scene query and body against props", "robust
inequalities") become one design here.

The requirement: the scene names props and their placement, never surface
rules. Which surface a hand, foot or body part meets, and how it rests there,
follows from the geometry.

## How it is done elsewhere

**Game engines automate only local cases kinematically.** Feet are grounded
by a raycast, capsule cast or sphere cast per foot. The pelvis drops to the
lowest foot, and each foot turns to the hit normal (Final IK Grounder; Unreal
Control Rig traces and the Foot Placement node). A hand on a wall is a trace
from the shoulder, with the effector set to the hit point and turned to the
surface normal. Nothing else is automatic. Unreal's Full Body IK takes
effectors, stiffness and limits, and has no environment collision. Richer
interactions use authored markup: Final IK's InteractionSystem needs
interaction objects on props, Unreal's Motion Warping needs warp windows and
targets, and Contextual Animation needs scene assets. Torso, hip and knee
contact with furniture is avoided by the animation itself, not solved.

**The automatic, whole-body answer in engines is physics.** An active ragdoll
is a set of rigid bodies with two drives:
- joint motors toward the target pose, which hold its shape;
- capped world-space pins toward target positions, which hold where it is.

The physics engine resolves contacts, so nothing passes through props. A
hand pinned with a capped force to a target inside a table stops on the
table, and the leftover spring force bends the elbow, shoulder and torso;
this is the "posture adjusts" behaviour. Friction gives resting and sliding.
Examples: RootMotion PuppetMaster (muscles plus `pinWeight`), Unreal Physics
Control (world-space controls with `max_force`), Jolt Physics ragdolls (motors
toward a pose, automatic filtering of collisions between adjacent bodies,
stabilisation of mass ratios), and MuJoCo position actuators.
- Unity: www.root-motion.com/puppetmasterdox/html/page5.html
- Unreal: dev.epicgames.com, PhysicsControlComponent and PhysicsControlData
- Jolt: github.com/jrouwe/JoltPhysics, Physics/Ragdoll

**Robotics has the general kinematic answer.** Collision-aware IK libraries
solve each step as a small quadratic program (QP): goals are least-squares
terms, and collisions are linear inequality rows.
- mink (MuJoCo differential IK) asks the collision pipeline for the signed
  distance d and witness points of each nearby pair. With normal n and the
  witness points' Jacobians, it adds the row
  `-n^T (J2 - J1) dq <= gain * (d - d_min)`. This "velocity damper" lets a
  gap close by at most a fraction of itself per step, so it never overshoots.
  github.com/kevinzakka/mink, limits/collision_avoidance_limit.py
- pink (Pinocchio plus coal) does the same with barrier functions.
- Drake folds all pairs into one smoothed minimum-distance constraint.
- Distances come from one generic geometry layer (GJK/EPA on convex shapes,
  or signed distance fields). New shapes need no solver changes.

A hand pulled toward a target behind a surface moves until its row is
active, then slides along the surface. Only the normal direction is
constrained, and the rest of the body takes up the difference through the
least-squares objective. No stiff penalty is involved, so the stall seen when
our floor penalty was made stiffer does not arise.

**Research placing people in scenes** (PROX, POSA, COINS, Villegas 2021) uses
the same parts as soft terms:
- a scene signed distance field (voxel grids of 256^3 to 512^3);
- a penetration penalty on body vertices;
- a contact term on vertices that are close (PROX: a robust distance on a
  fixed set of about 1100 contact vertices) or predicted to touch (POSA);
- a pose prior.

None guarantees zero penetration. Palm or sole alignment is always a separate
term switched on by contact. Collision alone does not turn a palm flat.

## Options for this solver

**A. Inequality-constrained least squares on the skin (the robotics
pattern).** Keep the current solve: goals, prior, damping, analytic Jacobians
and skin samples skinned in closed form. Every skin sample within a few
centimetres of a scene shape becomes an inequality row instead of a penalty.
- Gains:
  - It uses the real skin, not a proxy.
  - It is deterministic and bounded in time (8 to 20 steps).
  - It keeps the authored pose and the reaches as objectives.
  - It needs no new dependency.
- Costs:
  - A small QP per step, written in TypeScript: the active rows number tens
    and the variables about a hundred, so a dual projected Gauss-Seidel or a
    small active-set method is enough.
  - A geometry layer.
  - Explicit terms for things physics gives for free: alignment on contact,
    and a gentle "settle" onto seats and edges.

**B. A physics settle after the kinematic solve (the engine pattern).**
Build a capsule ragdoll from the solved pose. Give it strong motors toward
that pose and capped pins on the pelvis, supports and hand targets, with
little or no gravity. Run a fixed number of steps against static props and
read back the bones. JoltPhysics.js is the best browser fit: MIT licence,
about 0.9 MB gzip, a humanoid ragdoll API with swing-twist limits and motors,
and capsules, hulls, meshes and height fields.
- Gains:
  - Non-penetration, resting contact, friction and weight for free.
- Costs:
  - A new dependency.
  - Contacts are only as good as the capsules or hulls; skinned bulges and
    clothing still clip.
  - Stiffness tuning trades sag against jitter.
  - Drift from the authored pose.
  - Starting overlaps (from the kinematic pose) inject energy.
  - Pins are needed to keep the figure from falling.
  - The time budget in the browser is unverified.
  - It still needs the kinematic solve for a good start, and it adds no
    intent: a free hand still needs something to choose a target.

**C. Both.** A as the solver, B later as an optional "weight" pass (cloth
and cushion compression, slumping) if wanted. Not needed for clipping.

## Recommendation: A

It is the general mechanism the software closest to our problem uses
(robotics IK with collisions; scene-fitting research for the skin terms). It
fits what is already built: each skin sample's Jacobian is already in the
solve. It also removes the special cases that stand in for it today:
- arm points against boxes;
- the floor rule's penalty;
- the 4 cm target snap;
- the 12 mm palm offset;
- `surfaceUnderFoot`, and the floor and seat heights.

Physics would guarantee non-penetration only at capsule resolution, and it
trades the authored pose for stability tuning.

## Design

1. **Scene query.** One interface built from the scene, with no DSL changes:
   `closest(p) -> { d, normal, shape }` (signed, negative inside) over every
   prop part and the ground.
   - Analytic shapes now: oriented boxes, a plane, and capsules for poles.
   - Height fields for terrain: d is about `(y - h(x, z)) * cos(slope)`.
   - Meshes later, through a signed distance grid per prop built once (the
     PROX approach), with three-mesh-bvh for building it.
   - A broad phase: per-bone groups of samples (the floor rule's groups)
     against prop bounding boxes.
   - Measured cost: skinning all of a figure's samples (800 to 4700) takes
     0.04 to 0.4 ms, and a box distance about 14 ns. With the broad phase,
     a few hundred active queries per step fit easily.
2. **Inequality rows.**
   - Each sample with d below a band (about 5 cm) adds
     `-n^T J dq <= gain * (d - d_min)`, with d_min about 3 mm.
   - This covers body, seat, hands and feet against props and the ground,
     and replaces the floor rule and the arm obstacle points. Self-collision
     rows between limb capsules move to the same form, keeping the allowance
     for overlap the pose already has.
   - Each Gauss-Newton step solves the damped normal equations subject to
     the rows. Its dual is an m-by-m non-negative least-squares problem over
     the active rows, where `H = J^T W J + lambda I` is already factored.
   - Rows get a bounded slack, so an impossible target (a hand behind a
     wall) degrades to "as close as possible" instead of failing.
3. **Step filter.** Clamp each step so no sample moves farther than its
   current distance to the nearest shape (the line-search filter of IPC, in
   cheap form). This stops tunnelling through thin geometry between steps.
4. **Contacts found from geometry.**
   - Reach targets: a hand or foot target inside or within a band of a
     surface is projected onto it, and the surface normal becomes the
     target's normal. This generalises today's snap to every shape, terrain
     included.
   - Alignment: when a palm's or sole's rows are active, a term turns it to
     the surface normal (`1 - cos` between palm and surface normals), the
     way engines turn feet to the hit normal.
   - Supports: the pose still says what carries the body (`support(seat)`,
     knees, back), but the surface under each part comes from the query
     instead of `floorY` and `seatY`. A seat on a beam edge then knows the
     edge.
   - Feet: planting asks the query under the heel and ball, so a foot on a
     slope or step plants on that surface, turned to its normal and clamped,
     as Grounder does.
5. **Settling.** A weak downward pull on the pelvis, stopped by the same
   rows, lets a seated or leaning body come to rest on what is under it.
   Phase 4's balance term (centre of mass over the support polygon) goes
   here.
6. **Final check.** If any sample is still inside a shape beyond tolerance,
   run a few steps with only the rows and the prior. If the body started deep
   inside a prop, try a small search over root offsets (as POSA does).

What the DSL keeps: props, placement, poses, reaches and declared supports.
Clipping rules, nearest surfaces, contact normals and seat heights all come
from the geometry.

## Risks

- **Linearisation.** Rows hold to first order. A few millimetres of residual
  penetration is expected; d_min and the final check cover it.
- **Sampling.** Box edges and thin poles can poke in between skin samples.
  The sample spacing (6 to 25 mm) must stay below the margin, or a per-bone
  capsule test has to back it up.
- **Normals of a distance field** flip across a box's medial axis or inside
  concave meshes, so a body that starts deep inside can be pushed out the
  wrong side. The step filter and the final check help.
- **Wrong side of an obstacle.** An arm can end up on the wrong side of a
  pole; the pose prior and the start pose decide.
- **The QP is new code.** No TypeScript IK QP to reuse was found.

## Plan

1. Prototype in the gitignored harness:
   - scene query (boxes, plane);
   - inequality rows on the skin with the dual solve;
   - the step filter;
   - target projection and palm alignment.
2. Gate on the test scenes. Skin inside props should drop from 12-23 mm
   (hands) and 16-23 mm (bodies) to about 3 mm or less, with reaches no
   worse. The all-figure harness must not regress on gaits and statics, and
   time must stay within about 2x.
3. Integrate. This replaces the arm obstacle points, the floor penalty, the
   snap, the palm offset, `surfaceUnderFoot` and the floor and seat heights
   (`supportUnder` builds the query instead).
4. Then terrain (height fields through the same query) and phase 4 (balance).

## Prototype results

The prototype is a copy of `solve.ts` and `fullBody.ts` in the gitignored
`scratch/contact-eval/solvers/qp/`. It was measured on the 13 test scenes
and 4 examples (78 figures) with `scene.ts`, a harness that builds each
figure's input the way the viewport does, and on the all-figure harness.
The scene is oriented boxes plus the ground plane.

### What changed from the design

- **Augmented Lagrangian instead of a QP.** The QP version came first
  (inequality rows per bone group and shape, dual solved by projected
  Gauss-Seidel). It converged badly in 8 to 20 steps:
  - The linear model of a step was poor. Other skin entered shapes within
    the step, the closest sample switched, and blended samples moved through
    their main bone only.
  - Rows the variables could barely move asked for unbounded steps.
  - Line searches cut steps to almost nothing.

  The augmented Lagrangian keeps the existing least-squares loop: each skin
  sample inside or touching a shape is a row at a contact's weight, plus a
  multiplier that grows by the remaining overlap every third step. That
  converged.
- **The way out of a box.** A sample inside a box goes out through the face
  toward its bone group's centre, not its nearest face. A thigh 16 mm into a
  4 cm chair seat was pushed out of the seat's underside by its nearest
  face, against its neighbours.
- **Palms.** A palm target on a surface sits the palm's measured depth
  (from the hand's skin samples) off it, not 12 mm. The hand IK starts the
  hand a further centimetre clear, so the solve presses it down from
  outside. Hands that started inside a pedestal or table were pushed out of
  the wrong side.
- **Soft tissue.** Skin moving mostly with the hips or thighs may sink up to
  12 mm (times height / 1.75) into furniture, not into the floor. Pushing
  thighs off a chair's front edge lifted the knees and the feet off the
  floor; the old solver left the edge 15 to 20 mm in the thigh, which reads
  as compression.
- **Standing feet.** The ground limit leaves out the skin of a foot that has
  a sole goal (standing, walking). This includes heel skin below the ankle
  that a rig weights to the shin. That skin was pushed up 13 mm by the
  ground limit while the foot plan put the foot down, and the gaits of the
  low-poly models jumped 30 mm at those moments.
- **Multipliers capped** at the equivalent of 5 cm. At 1 cm, a reach could
  pull a torso 40 mm into a table.
- **A final check.** Up to 6 more steps, with multipliers updated every
  step, if skin is still more than 1 mm inside something. The check runs
  after the last step, not before it, and while it runs a step may not push
  skin further in. Before, the last step could leave toes 6 mm in the floor
  (soldier sitting on the ground) or fingertips 11 mm in it (planks).
- **Seats.** A seat contact measures against the seat box it sits on, and
  the seat landmark is kept at least 5 cm in from the box's edges (no
  perching on a corner).
- **Shoulder range.** The upper arm may go at most 60 degrees behind the
  chest's plane and not across the back. An arm with no reach keeps whatever
  its authored pose asks for. Without this, a reach across the body (the
  pilot's hand on a pole on her other side) went behind her back and
  stretched the mesh.
- **Robust reach.** Beyond 0.12 x height from its target, a reach pulls
  with a constant force (Huber). An unreachable target no longer drags the
  torso through a table or stretches the arm.
- **Cross-body start.** A hand IK start on the other side of the body is
  moved 0.15 x height in front of the chest, so the solve starts from a
  reach in front, not behind.
- **Resting feet slide.** A seated or resting foot may move 1.5 cm (times
  height / 1.75) across its surface.
- **Gear (rig, in `src/rig/rig.ts`).** Torso-weighted skin hanging well
  below the hip joints, or beside the thighs at belt height, is not a body
  or seat sample. The construction worker's belt hammer was the lowest seat
  skin, and he sat 18 cm high on the beam (in both solvers).
- **Solve loop.** A step cap (0.6 rad, 15 cm), Levenberg-Marquardt damping
  instead of stopping when a step is rejected, and 4 halvings per line
  search.
- **Broad phase.** Bone groups, then 5 cm clusters placed with their bone,
  then samples. Box rotations are cached.

### Numbers

Test scenes and examples, 78 figures (`scene.ts every`):

| | Current solver | Prototype |
| --- | --- | --- |
| Strict skin inside props (hands, arms, torso, feet), worst | 38 mm; 10 figures over 3 mm | 8 mm; 1 figure over 3 mm |
| Soft skin (hips, thighs) inside props, worst | 19 mm | 12 mm |
| Hand reach error, worst | 22 mm | 23 mm (none over 30 mm) |
| Planted feet off their surface | none over 3 mm | 3 figures, up to 23 mm |
| Seats off the seat | 1 figure, 10 mm | 3 figures, up to 8 mm |
| Time per figure, mean / worst | 3.9 / 15 ms | 7.6 / 47 ms |

Both columns use the corrected test scenes (see `test-scenes.md`); the
scene fixes and the gear rule help the current solver too.

All-figure harness: environment cases, worst skin into the surface:

| Case | Current | Prototype |
| --- | --- | --- |
| Palm on table | 44 mm | 7 mm |
| Palm on low table | 46 mm | 4 mm |
| Palm on wall | 46 mm | 4 mm |
| Reach over table | 89 mm | 7 mm |
| Hand on floor | 45 mm | 5 mm |

Gaits are unchanged: knee bump, pelvis jerk, stance contact and sink are
all within 0.3 of the current solver. Static poses are within 2.5 mm of
their surfaces (the current solver: 6.5 mm). One palm on a wall falls
47 mm short of it (soldier), as with the previous prototype round.

Side by side, scene by scene (`scratch/compare/`, two viewports, the
prototype following the current solver's camera):

- **Lunch on the beam.** The construction worker sat on his hammer (fixed by
  the gear rule, both solvers). The last worker's seat is fully on the beam
  (86% with the current solver).
- **Bus stop, reach across the body.** The current solver puts the arm
  behind her back and tears the shoulder; the prototype reaches across her
  front.
- **The proposal, background table.** The current solver leaves a diner's
  thighs through the table's front edge; the prototype puts them under it.
- **Doorstep, lamppost.** These stretched because of scene errors (targets
  on the wrong side of the body); with the scenes fixed, both solvers are
  close, the prototype a little straighter.
- **Stoop, dip, dojo, homecoming, puddle, rooftop, two people talking.** No
  visible difference: little or no prop contact.

### What is left

- **Planted feet lift away from chair and table legs** they overlap (up to
  23 mm, the proposal; 13 mm, the cafe), instead of sliding aside. The
  1.5 cm slide helps but is not enough; the resting foot needs a contact
  formulation (on the floor, free to slide) instead.
- **Three seats float up to 8 mm** where thighs meet a front edge (the
  proposal).
- **Figures do not collide with each other** (the dojo kick, the dip, the
  proposal's knees). Only props and the ground are shapes.
- **A gripping hand on a pole** keeps its fingers out of the pole, which
  leans the body a little (the bus stop pilot).
- **Soldier hugging knees**: skin near the floor holds the seat 2.5 mm up and
  the hands 39 mm short of the knees; without the ground limit the seat
  sinks 4.5 mm instead.
- **Speed.** About 2x the current solver on average, and 4x for the
  MakeHuman figures (about 4700 skin samples each) at a table. The prototype
  evaluates 2 to 3 times as often (line-search retries and the final
  check), and each evaluation costs about 60% more.
- **Sensitivity.** Small changes move the results of the scenes with many
  competing contacts (the proposal, the cafe) by tens of millimetres.
- **The flat hand shape** holds the thumb below the palm, so a thumb stays
  in the table (in the current solver too). This is a hand shape issue.
- **Scene targets** behind an obstacle now fall short, as they should. The
  test scene "The proposal" asked for a forearm under the far side of a
  table; it now rests the forearm on the table.
