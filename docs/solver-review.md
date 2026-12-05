# Solver review: design and fixes against known approaches

Status: review written after phase 3 of `contact-solver-design.md`, before
phase 4 (balance). It compares the solver as built with game engines,
animation tools and research, lists what is tuned to the current models,
and proposes the next steps. Nothing here is implemented yet except the two
bug fixes listed under "Found by the test scenes".

## Summary

The core is sound and standard for a static poser. One damped least-squares
solve over the whole body, with a pose prior, analytic Jacobians and contact
measured on skin samples, is the approach of model fitting in vision and
robotics (SMPLify, PROX, mink). Engines mostly use position-based or
heuristic multi-effector solvers built for per-frame speed (Unreal's Full
Body IK, Final IK, HumanIK). For one pose at a time, the least-squares
formulation is the better fit: contacts, reaches and limits are coupled in
one solve instead of applied in turn.

What will not scale to more models, props and uneven ground:

1. **The scene is a flat floor plus boxes.** A floor height (`floorY`) and
   "up" are built into a dozen places. Props are oriented boxes, and only the
   arms and hands are kept out of them. The body, the legs and the feet go
   into tables, chair backs and poles (16 to 23 mm in the test scenes, and
   66 mm in an earlier staging of the lamppost).
2. **Hard constraints are penalties.** No penetration and no going through
   the floor are quadratic penalties inside a fixed-iteration solve. Raising
   their weight stalls the solve (seen in phase 3), and more contacts will
   make this worse.
3. **Per-model knowledge lives in solver constants.** Clearance radii,
   contact patch sizes, the palm offset, hand length, joint limits and the
   garment rule are global numbers scaled by overall height. Engines and
   avatar formats keep these as per-character data. Height scaling assumes
   adult proportions, which anime and chibi bodies, mannequins and bulky
   gear do not have.
4. **Figures do not see each other.** A reach to another figure uses that
   figure's solved landmarks (two passes), but bodies pass through each
   other, and one figure cannot support another (a dip, a carry, a lift).

None of these needs a new solver. They need a scene query interface, a
per-model profile, and a better treatment of inequalities inside the
existing solve.

## How the design compares

| Area | This solver | Engines and research | Verdict |
| --- | --- | --- | --- |
| Solver | Damped Gauss-Newton, analytic Jacobians, exp-map updates, fixed 8 or 20 steps, pose prior | Unreal Full Body IK: position based, per-bone stiffness, fixed iterations. Final IK: FABRIK spine plus effectors. HumanIK: pull/resist per effector. SMPLify, PROX: least squares with priors | Same family as fitting work; more principled than heuristic pulls. Keep |
| Prior | Per bone kind stiffness | Unreal per-bone stiffness and preferred angles; HumanIK resist | Same, but ours is hardcoded per kind, theirs is per-character data |
| Joint limits | Hinges only (knee, elbow, knuckles), thumb base turn | Unreal per-axis limits; Unity Humanoid muscle ranges per avatar; VRM | Shoulders, hips, spine and neck have no limits: a strong reach can twist them past anatomy |
| Feet | Heel, ball and toe roll; plant weight by height; ankle and orientation goals | Final IK Grounder, Unreal Foot Placement: per-foot raycast, plane from hit normal, pelvis offset, heel lift before hip drop | Same ideas, but the ground is a height, not a per-foot plane |
| Contact points | Skin samples per region, skinned in closed form; softmax-weighted minimum | PROX and POSA: annotated vertex sets on a downsampled mesh against a scene SDF; Villegas 2021: skin-weight vertex groups | Same as the research. Ours chose regions automatically from skin weights; PROX found hand-picked candidates better than all vertices |
| Self-collision | One capsule per bone, measured from the mesh; allowance for overlap the pose already has | SMPLify (2016) capsules, replaced in SMPLify-X by mesh-based terms; Villegas: per-triangle fields weighted by geodesic distance | Ours is the older method. Fat thigh capsules hold crossed legs apart (sit_ground on soldier_modern) |
| Scene | Flat floor, oriented boxes (`boxDistance`), surfaces under single feet | Engines: per-contact casts against colliders. PROX: scene SDF grid. HumanIK: an oriented plane per limb | The main gap for terrain and props |
| Inequalities | Hinge penalties, equal weight to contacts | mink: linearized inequality rows in a QP. Kanoun 2011: inequality task hierarchy. IPC: barrier with a collision-free line search | Ours stalls when a penalty is stiff; the standard fixes are active sets or augmented Lagrangian |
| Garments | Vertices weighted more than 25% to the added skirt bones are left out | Unreal cloth collides with per-asset physics shapes; VRM collider groups are authored per model | Ours depends on the skirt bones `prepare.ts` adds. A robe without them, or a single-mesh model, is not covered |
| Multi-character | Two-pass landmark targets; no collision or support between figures | Cascadeur: any contact, other characters included, is a support ("fulcrum") | Missing |
| Balance | Planned (phase 4) | Boulic's inverse kinetics; Cascadeur: centre of mass over the support polygon | The plan matches the literature |

One reviewer flag was checked and kept: the softmax-weighted mean used as a
smooth minimum sits above the true minimum by at most its width (0.5 to
1 mm). That is by design. A log-sum-exp minimum sits below by the width times
the log of the sample count, which was about a centimetre over a sole's
hundreds of samples (phase 3). A top-k active set, as in Villegas 2021, would
also work.

Sources: Unreal Full Body IK
(dev.epicgames.com/documentation/en-us/unreal-engine/control-rig-full-body-ik-in-unreal-engine),
Foot Placement settings (AnimationWarpingRuntime API pages), Final IK
Grounder (root-motion.com/finalikdox/html/page9.html), HumanIK solving steps
and floor contact (help.autodesk.com, HumanIK SDK help), Unity muscle
definitions (docs.unity3d.com Manual/MuscleDefinitions), VRM 1.0 humanoid and
spring bone specs (github.com/vrm-c/vrm-specification), mink limits
(kevinzakka.github.io/mink/api/limits.html), IPC (ipc-sim.github.io),
Villegas et al. 2021 (arxiv.org/abs/2109.07431), PROX (arxiv 1908.06963),
POSA (arxiv 2012.11581), TUCH (CVPR 2021), Cascadeur fulcrum points
(cascadeur.com/help/fulcrum_points).

## What is tuned to the current models

Each item works on the current figures but encodes an assumption that a new
model can break. The proposal column moves it into data measured from the
mesh at load (the way capsules and sole points already are), with a
per-model override in the manifest.

| Item | Where | Assumption | Proposal |
| --- | --- | --- | --- |
| Arm and hand clearance radii: elbow 3.5 cm, wrist 2.5, palm 1.2, finger joints 0.7 to 0.9 (times height / 1.75) | `fullBody.ts` armPoints | Adult proportions, bare hands | Use the hand and forearm skin samples against obstacles (like the floor rule), or the measured capsules. Sleeves and thick hands then stay out (Rocketbox hands are 12 to 23 mm into tables now) |
| Palm 12 mm off a surface | `fullBody.ts` hand goal, `solve.ts` hand IK | Hand thickness | A palm-on-surface contact on the palm's skin samples, as feet already have |
| Hand length 7.5 cm, elbow pole regions 30 and 12 cm (times height / 1.75) | `solve.ts` hand reach start | Adult hand and torso proportions | Measure from the rig (hand bone to fingertip end, chest capsule) |
| Contact patch radii (knee 7 cm, back and front 15, back of head 9, times height / 1.75) | `solve.ts` PATCH_RADIUS | Adult proportions | Measure from the part's capsule radius, or store the patch as a vertex set in the profile |
| Belly and chest spheres, radius 10 cm (times height / 1.75) | `collision.ts` TRUNK_SPHERES | Average belly | Measure from the mesh like the capsules (a heavy figure's belly is larger) |
| Step height limit 30% of height; trailing-foot range 10 to 20% of height; rest range 8 to 15% of height | `solve.ts` MAX_STEP, planFoot, REST_RANGE | Leg length is a fixed share of height | Scale by leg length (hip to sole). A chibi's legs are a much smaller share |
| Knee, elbow, knuckle and thumb limits; no ball-joint limits | `fullBody.ts` | One anatomy for all | Per-model joint limits with these as defaults; add swing-twist cones for shoulders, hips, spine and neck |
| Garment rule: more than 25% weight on skirt bones | `rig.ts` analyzeSkin | Garments get skirt bones in `prepare.ts` | Keep as the default, add a manifest override (vertex groups or material names) for robes and single-mesh models |
| Head and neck split 40/60, torso split evenly over spine bones, thumb curl coupling 0.3 | `solve.ts` setLocalRotations | Typical bone counts | Fine as defaults; expose in the profile if a model needs it |

Data-driven parts already working as they should: bone mapping with rest
corrections, capsules and sole points measured from the mesh, skin samples
by region, half-joint helper skinning, Rocketbox head end points and
Quaternius foot geometry handled in rig preparation.

## Ground and props: what terrain needs

Every residual that touches the world asks one of two questions: how high is
the floor here, and is this point inside a box. Uneven ground, slopes,
stairs and props that are not boxes need one interface instead:

```
interface SceneQuery {
  /** closest surface point, outward normal and signed distance (negative inside) */
  closest(p: Vector3): { point: Vector3; normal: Vector3; d: number };
  /** what is under p: height and normal of the walkable surface, or null */
  ground(p: Vector3): { y: number; normal: Vector3 } | null;
}
```

The flat floor, oriented boxes, height fields and, later, meshes (with a
bounding volume tree) all implement it. Each residual then linearizes
against the local tangent plane, `n . (x - p)`, as PROX and mink do:

- soles, contacts and the floor rule use `closest` instead of `y - floorY`;
- foot planning plants on `ground` under the heel and ball, turning the foot
  to the surface normal (clamped, as Grounder does) instead of to "up";
- obstacles, body included, use `closest`, so a pole, a ramp or a curved
  bench needs no new solver code;
- `supportUnder`, `surfaceUnderFoot`, `onSurface` and `propBoxes` in the
  viewport and solver collapse into the one query.

Places that assume a flat floor today: `Support.floorY` and `seatY`, the
`ContactGoal.y` height, soles, `landmarksAbove`, `levelAngle`,
`floorHeading`, `orientPlanted`, plant weights from a height difference, the
supporting hand placed on `(x, floorY, z)`, and the viewport's
`supportUnder`.

## Found by the test scenes

Thirteen test scenes (`docs/test-scenes.md`) were rendered in the app and
measured with a local harness that builds each figure's solver input the
way the viewport does.

Two bugs, both fixed:

- **Seated feet stretched to the floor.** On a seat, every foot was moved
  down to the floor before its rest weight was taken, so a foot weighed
  fully whenever the leg could stretch that far. Workers on a 1.1 m beam
  stood half up with straight legs. The weight is now taken from the pose as
  authored, and a foot moves down only by its weight.
- **A foot on a surface did not carry the body.** A pose with one foot
  reaching a raised base and the other leg lifted was grounded on the lifted
  foot alone, so the body was lowered until that foot reached the floor. A
  foot reaching onto a surface now counts in the grounding, by its height
  above that surface.

The all-figure harness is unchanged by both (gaits, statics and environment
cases within 0.1 mm of phase 3).

Limitations the scenes show (not fixed):

| Scene | What goes wrong | Cause |
| --- | --- | --- |
| Diner face-off, The proposal | Seated bodies 16 to 20 mm into the table or chair | Only arms are kept out of props |
| Lamppost swing | The pole 23 mm into the body, the foot 38 mm into the base or pole | Same |
| Diner face-off | Hand skin 12 to 23 mm into the table and counter (Rocketbox) | Fixed palm offset and clearance radii, not the hand's skin |
| Standing over the fallen, Dojo, Celebration dip | A foot or torso inside another figure | No collision between figures |
| Celebration dip | The dipped figure stands on her own feet, leaning back unsupported | No support between figures |
| Lunch on the beam | A figure leaning back on its hands slides its seat toward the front edge of a 30 cm beam | A seat contact is a height, not a surface with an edge |
| Lamppost swing | A foot target on a prop is its top centre; a point on a prop's top is a kick target, not a surface | Foot targets do not snap to surfaces the way hand targets do |
| Celebration dip, Dojo, Rooftop landing | Planned feet are fine; there is no balance (a lean held by nothing) | Phase 4 |

## Proposed next steps

In order of value for more models, props and terrain. Each is gated by the
harness and the test scenes, as phases 1 to 3 were.

1. **Scene query and body against props.** Introduce `SceneQuery` with the
   flat floor and oriented boxes. Keep the body's skin samples (the
   floor-rule groups already exist) out of every obstacle, not only the
   arms. Replace the arm and hand clearance radii with hand and forearm skin
   samples, and the 12 mm palm offset with a palm skin contact. Snap foot
   targets near surfaces as hand targets are. This fixes most of the table
   above and is the base for terrain.
2. **Robust inequalities.** Move no-penetration terms (floor, props, self)
   to an augmented Lagrangian (a multiplier per active constraint, updated
   between a few outer passes) or to linearized inequality rows solved per
   step. Add a convergence test so the fixed counts become maxima. This
   removes the stall that stopped a stiffer floor in phase 3.
3. **Per-model posing profile.** Generated at load, overridable in the
   manifest: joint limits (with ball-joint cones), clearance from the skin,
   contact patches, garment mask, foot outline, segment masses. Measure
   lengths from the rig instead of height. Use VRM humanoid and collider data
   when present. This also suits the earlier idea of using the harness to
   onboard and gate new figure models.
4. **Terrain.** Height fields and slopes through `SceneQuery.ground`: per-foot
   planes, foot orientation to the normal, pelvis offset with heel lift
   before hip drop (Unreal Foot Placement).
5. **Balance (phase 4).** Centre of mass from segment masses over the support
   polygon of loaded contacts, a one-sided term below contacts and above the
   prior, projected along gravity on slopes. Easier after step 2.
6. **Figures together.** Other figures' capsules or skin as obstacles, then
   support between figures (solve the pair together or alternate), which a
   dip, a carry or a lift needs.

Self-collision with fitted sphere sets in place of one capsule per bone
(the crossed-legs case) can go with step 3.
