# Posing and contact

This document follows a pose from joint angles to a skinned figure standing on
the floor: how one pose definition drives any humanoid rig, how deep bends
keep their shape, how limbs stay out of the body, and how the figure meets
the ground and props.

## Retargeting to any rig

- **Bone names.** `src/rig/boneMap.ts` maps a model's bone names onto a
  canonical humanoid skeleton. It recognizes Mixamo, Unreal and Quaternius,
  VRM, Rigify, 3ds Max Biped and plain names. A `boneMap` entry in
  `public/models/manifest.json` can override any mapping. A head without an
  end bone (Rocketbox has only face bones under it) is taken to be upright
  at rest, with its crown 12% of the figure's height above the head joint,
  which gives it a collision capsule and a top-of-head landmark. Fingers
  numbered 1-4 are read as the three phalanges and the tip (Mixamo), unless
  the 4 has a child of its own: then the chain starts at the metacarpal
  (Quaternius), so 1 is skipped and 2-4 are the phalanges.
- **Bind pose.** A file's bone transforms hold whatever pose the armature
  was in when it was exported. The Quaternius characters come in mid-stride,
  one foot forward and turned, which every pose then inherited (seated feet
  twisted and splayed). `src/rig/prepare.ts` first puts every skinned bone
  back into its bind pose, the pose the mesh was skinned in, recovered from
  the inverse bind matrices. three.js's `Skeleton.pose()` does the same but
  ignores transforms above the root bone, such as Mixamo's 0.01-scaled
  Armature node, so it is done by hand.
- **Hierarchy.** The solver poses a fixed chain: hips, thigh, shin, foot and
  toes; upper arm, forearm and hand. `src/rig/prepare.ts` re-parents bones
  that hang elsewhere, keeping their world transform, once per loaded model.
  3ds Max Biped skeletons (Rocketbox) hang the thighs from the first spine
  bone unless Biped's "Triangle Pelvis" option was on, which made the legs
  swing whenever the chest turned; IK-style game rigs (Quaternius) hang the
  feet from the root, so they stayed put while the legs bent.
- **Rest pose.** `src/rig/rig.ts` measures each rig in its rest pose and
  normalizes it: facing +Z, feet on the ground, scaled to the figure's
  height. For every bone it computes a rotation `C` from the rest pose
  (T-pose, A-pose or anything else) to an anatomical zero pose: standing,
  arms down, palms facing the thighs.
- **Solver.** `src/pose/solve.ts` builds each bone's rotation `R` in the zero
  pose's frame from the pose's joint angles, then adjusts it for reaches,
  contact and collisions. The bone's final rotation is `R * C * rest`, where
  `rest` is the bone's rotation in the model's rest pose. Because `C` absorbs
  the differences between rigs, the same angles give the same pose on every
  model.
- **Landmarks.** `src/pose/landmarks.ts` defines named points on the body
  (face, cheeks, shoulders, hips, knees, heels, toes and so on), placed
  relative to bones. They label body parts in the interface, serve as reach
  and look targets, and give the solver points to ground the body with.
  The sole points are the heel (a fixed offset behind and below the ankle),
  the ball (under the toes joint) and the toe tip (the toes bone's end). A
  foot without a toes bone (Quaternius) has its heel, ball and toe tip
  measured from the skin instead (`soles` in `src/pose/rigData.ts`):
  those rigs end the foot bone well short of the toe tip and skin the back
  of the heel to the shin, so bone positions put the toe tip up to 9 cm off.

The solver works in this order:

1. joint angles from the pose;
2. foot reaches, started with two-bone IK;
3. grounding: a standing body on its feet, a body resting on a seat, knees,
   hands, back or front on those parts (see Supports under the figure);
4. legs the animation puts into each other are turned apart, then each foot
   is planned: how firmly it is planted, and where and how it would rest on
   its surface;
5. the head turned toward a look target (the eyes take the last 20
   degrees, the head up to 70, the trunk the rest up to 40), then hand
   reaches, each arm
   placed where it is most comfortable (see Reaches);
6. the full-body solve (`src/pose/fullBody.ts`), which holds the planted
   feet and the parts the body rests on, keeps the skin out of props, the
   ground and the bodies of figures a hand reaches (contact limits, below),
   puts palms on their targets, holds the gaze, keeps joints within their
   anatomical ranges and limbs apart, and keeps a standing body balanced
   over its feet. It runs twice: once to find the contacts, then again
   from that result with the passive tension of the muscles (see Natural
   posture), which hands a reach's motion from joints near the ends of
   their ranges to joints with slack. A sitting body is solved a second
   time with its pelvis held level and keeps whichever solve ends better;
   a hand holding another figure's hand or wrist is solved from above and
   from below, and the better kept.

The head turns before the hands reach and the gaze is held in the solve:
when the head turned last, a hand on the chin stayed where the chin had
been and the face turned into it.

Steps 2 and 5 only give the full-body solve a starting pose. For a gait
the solve is a smooth function of the pose, so a stride moves continuously
as its phase changes (gaits skip the tension pass). Why the solver is built
this way, and what was tried first, is in
[contact-solver-design.md](contact-solver-design.md),
[environment-contact-design.md](environment-contact-design.md) and
[natural-pose-design.md](natural-pose-design.md).

## The full-body solve

The full-body solve is a damped least-squares solve (Gauss-Newton with
Marquardt damping) over the pelvis, the spine, both arms, both legs, and the
thumb and first finger joints of a hand that rests on a prop or the floor. Each goal is a residual, an error the
solve makes small; a pose prior keeps each joint near the pose it starts
from. Unreal's Full Body IK and Final IK's FullBodyBipedIK likewise solve
every effector together with per-joint stiffness; the form of the costs
follows robotics IK libraries such as mink (a posture task and weighted
goals).

- **Prior.** Each joint costs one unit for a set change: the pelvis 6
  degrees of turn and 2 to 3 cm of travel, each spine bone 8 degrees, hips
  and knees 8, feet 12, hands 15, shoulders and elbows 20, fingers 25. The
  arms are cheap, so reaches move the arms first; the spine and pelvis
  follow when a target is out of the arms' reach.
- **Goals.** Each goal's weight is the error that costs one unit: 0.5 mm for
  a planted ankle and for a sole above its surface, 1 degree for a planted
  foot's orientation, 1 mm for a palm on its target and for limbs and props
  apart, 3 degrees for a palm facing its surface, 0.5 mm for a part the body
  rests on (the lowest of its points, a smooth minimum, on its surface),
  2 mm for a resting foot, and 0.5 degrees for the joint ranges: the knee
  from 2 degrees to 152, the elbow to 148, a knuckle from 15 degrees back to
  95, and the thumb's base no more than 35 degrees from its posed angle.
- **One-sided goals** (joint limits, collisions, soles) use a hinge: zero
  when satisfied, quadratic for the first 0.1 mm or 0.1 degrees, then
  linear. A satisfied constraint costs nothing, and the cost is continuous
  with its slope.
- **Contact limits.** Skin samples (see Exact contact) near a prop's box,
  the ground plane or the body of a figure a hand reaches get one row each,
  an augmented Lagrangian: a stiff hinge on the sample's overlap plus a
  multiplier that grows by the remaining overlap every third step, so the
  push builds up without a stiffness that would stall the solve. Soft
  tissue gives a little: thighs and buttocks sink up to 12 mm (share of a
  1.75 m figure) into furniture, and a thigh over a seat's front edge up
  to 40% of its radius there, tapering inward; a hand presses up to
  8 mm into the body it holds. The multipliers are capped (5 cm of push
  for props, 1 cm for another figure), so a limit that conflicts with a
  goal gives way instead of wrenching the pose.
- **Anatomical ranges.** The wrist, the forearm's turn, the shoulder's
  humeral turn, the hip, the neck and the trunk each have a range in every
  direction (`src/pose/anatomy.ts`, after physiotherapy tables), held by
  rows that act past the range (or past the authored pose, if the author
  went further). The trunk is read from where the chest's up axis points
  (lean, bend, then twist), not as Euler angles, which misread a trunk
  bent, leaning and twisted together.
- **Steps.** 8 for standing and gaits; 20 for a body resting on the floor
  or a seat, which can start further from its solution (a kneeling figure's
  back foot ten centimetres into the floor). The solve stops early once a
  step barely helps and no skin is inside anything, and takes up to 20
  more steps while skin is still inside a shape.
- **Analytic Jacobians.** A step turns a bone about an axis a through its
  joint o; a point p below it moves by a x (p - o). The range and tension
  rows take theirs by turning each bone a little.

Near full extension, two-bone IK moves the knee with the square root of the
remaining leg length, so a millimetre of pelvis motion could bend a nearly
straight knee by several degrees (the "knee pop" soft IK is designed
against). In the full-body solve a straight knee is simply expensive to
move, and the pelvis and the other joints take up the difference.

## Natural posture

Contact alone leaves a figure touching what it should while posed the way
no person would stand or sit. The solve adds what illustration, ergonomics
and biomechanics use to judge a pose (sources and measurements in
[natural-pose-design.md](natural-pose-design.md)):

- **Passive tension.** Muscles and tendons resist a joint more the nearer
  it is to the end of its range, slack through the middle and steeply
  stiffer near the end (Riener and Edrich's passive joint moments). Each
  joint direction's share u of its range (the wrist's bend and turn, the
  shoulder's raise and humeral turn, the hip, neck and trunk, the elbow
  and knee from their slack bends of 90 and 50 degrees) costs
  sinh(3u) / sinh(3). Only tension beyond the authored pose's is charged:
  the author's own extremes stay, and nothing drifts toward a neutral,
  but strain the solver adds (an arm placed for a reach, a head turned to
  a look) is paid for. A reach then moves the joints with slack left.
  The tension runs in a second pass, from the first pass's result: from
  the start it steered reaches into turning their palms away.
- **Balance.** A standing body that reaches nothing keeps its centre of
  mass (segment masses after Winter) over the hull of its planted soles,
  as Boulic's inverse kinetics does. Not for a gait instant (the body is
  moving) or a figure holding or held by another (weight passes between
  them).
- **A smooth spine.** Neighbouring spine segments turn alike, so a bend is
  shared along the spine (its line of action) instead of taken by one
  joint.
- **The shoulder girdle** follows the arm: above 40 degrees of elevation
  the collarbone rises and comes forward with it (scapulohumeral rhythm).
- **Comfortable arms** (see Reaches): an arm is placed where an ergonomic
  score (after RULA) is lowest, and the closer hand reaches.
- **A sitting pelvis** rests on both sit bones: the solve is repeated with
  the pelvis's roll held, and the lower final cost kept (a figure sunk
  into its seat at the start otherwise settled rolled onto one hip with a
  foot off the floor, while a figure reaching far to the side does roll).

## Skinning and deep bends

- **Dual quaternion skinning.** Figures are skinned with dual quaternions
  (`src/render/dqs.ts`, a patch of three.js's skinning shader chunks that the
  shadow pass uses too). Linear blend skinning loses volume at joints that
  bend or twist far, as in the "candy wrapper" of a twisted wrist.
- **Half-joint helper bones.** The human figure has helper bones at the hips,
  knees, ankles, shoulders, elbows, wrists and neck. Each follows half of its
  joint's rotation and takes part of the skin weights around the joint, so a
  deeply bent knee or elbow keeps its shape.
- **Forearm twist.** The wrist's `turn_palm_forward` motion (the forearm's
  twist) is applied by rotating the hand bone. The skin of the lower forearm
  follows through the wrist's helper bone, and the elbow crease does not turn
  with the palm.
- **Joint limits.** The solver limits the elbow to 148 degrees of flexion and
  the knee to 152; the wrist, forearm, shoulder, hip, neck and trunk keep
  to their anatomical ranges (see The full-body solve).
- **Loose garments.** Rigged models often skin long robes, dresses, skirts
  and coat tails to the legs, so a stride tears the cloth down the middle.
  Without a cloth simulation, the usual fix is to move the garment's weights
  from the legs to separate skirt bones. `src/rig/prepare.ts` adds two: one at
  the hips that turns by the average of the two thighs (as a "copy rotation,
  influence 0.5" constraint from each would), and one at the knees, its
  child, turning by the average of the two shins; the rig drives them in
  `Rig.apply`. Garment vertices are the leg-weighted ones well away from the
  leg bones (beyond about 0.15 to 0.25 leg lengths), or weighted to both legs
  below the crotch, which a real leg never is. A mesh island that is largely
  loose cloth (about a third of its leg-weighted vertices) moves to the skirt
  bones whole, so that the layers of a garment
  (a dress under a cape) move together, and the selection is smoothed over
  the mesh so the change of bones leaves no seam. Bodies and close-fitting
  clothes are left alone. Without collision, a skirt does not part for a
  knee: a kurta's panel hangs straight while the legs stride under it.

## Reaches

`reach` first places a hand or foot with two-bone IK (inverse kinematics:
solving the joint angles that put the end of a limb at a given point), which
gives the full-body solve its starting pose; the full-body solve then holds
the target. When the IK moves a leg, the knee points where the thigh bone's
forward axis points; a direction taken from the bend of the leg would be
lost as the leg straightens, and the knee would flip.

- **The closer hand reaches.** A reach given to the hand whose shoulder is
  clearly farther from the target than the other, free hand's moves to that
  hand (with its hand shape); crossed targets for the two hands swap. The
  solve reports what it changed.
- **The elbow** is placed where the arm is most comfortable: elbow swivels
  around the shoulder-wrist line are tried and scored by the shoulder's
  raise (against a horizontal arm, after RULA), the wrist's bend and the
  forearm's turn (each as a share of its range), the elbow's height and
  the elbow inside the torso, with a pull toward the usual elbow direction
  (down and back beside the body, forward under the hand in front of the
  face). A palm on a surface also tries each direction its fingers could
  point along the surface.

- **A hand on the body** (a cheek, a thigh, the chin) puts the palm 12 mm
  off the landmark, facing into it. The target moves with the body: when the
  solve bends the spine, the hand follows the chin. A hand on the head keeps
  its wrist, finger joints and fingertips out of the head's capsule (the
  palm itself touches), and its thumb base and first finger joints take
  part, so the fingers lie along the face; a reaching hand is otherwise
  exempt from self-collision, and its fingers ran up through the face.
- **A hand on the figure's own thigh, knee or shin** rests on the side of
  the limb that faces up, at its surface; on a knee, at the point between
  the kneecap's top and front that suits the arm best.
- **A hand on a prop or the floor** puts the palm flat on the surface: the
  hand takes the `flat` shape, its thumb base and first finger joints (and
  the thumb's middle joint) lie on the surface, and its skin stays out of
  the prop (contact limits). A target out of the arm's reach bends the
  figure at the waist and hips, with the feet staying planted. A target
  point within 4 cm of a prop's surface or the floor (a point "on the
  table" written as a little above it) is moved onto that surface and
  treated the same way; in its relaxed shape a hand just above a table had
  its curled fingers in the table top, and the solve bent them every which
  way to get them out.
- **A fist on a surface** (`hand amy left fist` with a reach to the floor)
  rests on its knuckles: the forearm stands over them and the palm faces
  back toward the body, within 50 degrees. Laid palm down, the wrist bent
  to the end of its range and a three-point landing's trunk twisted.
- **A hand on a thin upright prop** (a pole) grips it from whichever side
  is most comfortable, the palm around the pole.
- **A hand on another figure** (`reach amy right_hand to ben.left_shoulder`)
  rests on that figure's skin: the hand keeps out of that figure's body
  capsules, pressing up to 8 mm in, and its target moves out of them. Its
  palm may tilt 60 degrees from the part's normal, since bodies are round.
  A hand holding another's hand or wrist covers it from above or cradles
  it from below, whichever ends better (the solver tries both). Only the
  reaching hand keeps out of the other body: bodies a scene overlaps on
  purpose (a dip, an embrace) are left be.
- **A foot on a prop** (`reach amy left_foot to step`) stands level, centred
  on the target, with its lowest sole point on the surface. It carries the
  body like a standing foot: the body is grounded on the lowest of the free
  feet (on the floor) and the feet on surfaces (each by its height above its
  own surface). So a figure with one foot on a post's base and the other
  leg lifted stands on the base, rather than being lowered until the lifted
  foot reaches the floor. A foot reaching a point in the air (kicking) holds
  its ankle there and carries nothing.

A reach goal can have a weight below 1 when two poses are blended. The hand
or foot then moves only that fraction of the way from where the joint angles
put it toward the target, with the two-bone IK alone.

## Self-collision

Capsules are fitted to the deformed mesh for each limb segment. The capsules
for the spine and chest use the body's front-to-back depth rather than its
width, and the chest capsule stops short of the neck, which is much thinner.
Spheres model the belly and chest. The solver resolves:

- legs against the trunk and each other: a crouching thigh against the belly,
  crossed shins, colliding feet;
- arms against the trunk, head, thighs and each other.

The capsules are measured from the skin, so loose clothing (baggy trousers,
a tool belt) can make leg capsules touch the belly or each other even when
standing straight; on a narrow-hipped model in baggy trousers that pushed the
knees outward in every stride. Each pair of leg shapes may therefore overlap
as much as it does in the zero pose, and pushes only when it comes closer
than that. Physics engines do the same for ragdolls (Unreal's physics asset
tool disables collision between bodies that overlap in the reference pose);
here the pair keeps colliding past that point, so a deeply folded thigh still
stops at the belly. Arm pairs get no such allowance: hanging arms overlap the
trunk at rest on most bodies, and it would let crossed arms sink into a heavy
belly.

The arms and legs are kept apart by the full-body solve: each pair is a
one-sided goal on the distance between the two shapes. A reaching hand itself is exempt, so a fist under the chin is
not pushed away from the chin; the rest of its arm still moves clear of the
body.

Two legs are handled in two parts. Rigs whose capsules are measured over
loose clothing, and heavy bodies, can have legs that the gait animation
itself puts into each other. Pushing them apart inside the full-body solve,
from deep inside a stiff goal, made the solve choose between going around
in front and behind differently from one phase to the next, and the knees
jumped. So:

- before the solve, legs the pose puts into each other are turned apart at
  the hips, by an amount that is a continuous function of the overlap
  (combined over pairs by a 4-norm, close to the largest without a jump as
  pairs start or stop touching). The turn is shared by how free each leg is:
  a leg is planted by how close its foot is to its surface (fully on it, not
  at all 5 cm up; a resting foot beside a seated or kneeling body, not at
  all 15% of the figure's height up), a swinging leg goes around a planted
  one, and two planted feet slide apart equally, as crossed feet do;
- the full-body solve then only keeps the legs from going further into each
  other: each leg pair may overlap as much as it does at that point.

## Supports under the figure

`supportUnder` in `src/render/viewport.ts` decides what the figure stands or
sits on:

- A standing figure stands on the floor, or on the top of a box, step or
  table when its position is over one.
- A sitting pose sits on a chair, bench, box or step whose footprint,
  enlarged by 12 cm on each side, contains the figure's position. If there
  are several, it takes the one the figure is most centred on, and a table
  only when there is nothing else. A chair prop is 90 cm tall including its
  back, so its seat height is taken as 46 cm (or the prop's height, if lower).
- A single foot over the top of a box, step or bench stands on it, if the
  top is no higher than 30% of the figure's height above the floor; the
  other foot stays where it is. The body is grounded on the floor, and the
  raised foot's leg bends to reach its surface.

The solid parts of props within reach (`propParts` in
`src/render/environment.ts`, the same boxes the props are drawn with: a
table's top and legs, a chair's seat, back and legs) and the ground are
shapes the whole skin keeps out of (contact limits, in The full-body
solve).

The pose's supports (see [pose-system.md](pose-system.md)) say what carries
the body. A body that rests on anything besides its feet is grounded on
those parts, and each is a contact in the full-body solve: the lowest of
its points (a smooth minimum, 4 mm wide) is held on its surface.

| Support | Skin (see Exact contact) | Surface |
| --- | --- | --- |
| seat | the buttocks and the upper back of the thighs | the chair or bench seat when the pose sits on one, else the floor |
| a knee | around the front of the knee | the floor |
| a hand | the palm, flat, fingers on the floor | the floor |
| back | the back, lower back and back of the head | the floor |
| front | the chest and belly | the floor |

A pose that would sit on a chair stands where there is none. A body resting
on the floor (not on a chair) also keeps every landmark above the floor, so
a lying figure's heels and hands, or a kneeling figure's other foot, do not
go through it. When a caller gives no supports, they follow from the ground
mode: the feet, the seat, or the parts within 3 cm of the lowest one.

## Standing, walking and running

Standing feet are planned the way game engines place feet on uneven
ground: each foot has a plant weight, and the planted foot is blended with
the animated one by that weight (see, for example, Unreal's Foot Placement
node and the Vulkan tutorial on foot placement in the references). The
pelvis and both legs are then solved together by the full-body solve.
Every step below is a continuous function of the pose, so a stride moves
smoothly as its phase changes.

In this section, the animated foot or leg means where the pose's joint angles
put it, before the solver adjusts it for contact.

1. **Plant weight.** Each foot gets a weight from its height above its
   surface (the floor, or a step under it): 1 on the surface, falling
   smoothly to 0 at 5 cm.
2. **Planted foot.** The foot is turned the way it meets the floor: the sole
   at the angle of its declared roll (see
   [pose-system.md](pose-system.md)), or, without a roll, flat or on the ball
   depending on how high the heel is. With a roll, the target is a
   direction, the foot's heading on the floor tilted by the roll's angle,
   which gives one answer whatever the animated foot's orientation. Without
   one, the foot is turned level by at most about 35 degrees.
3. **Toes.** Once the foot is on its ball, the toes are turned to keep the
   angle they have when standing flat, so they lie on the floor and the foot
   bends at the ball. The turn is blended in from the toes' animated angle,
   always from that same angle, so applying it again (in the ball pivot)
   does not bend them further.
4. **Ball pivot.** A foot with a declared roll that is on its ball and held above the floor by the leg lets
   its heel rise further until the ball reaches the floor, up to a foot pitch
   of 55 degrees. A foot already steeper than that, such as one at roll 2,
   keeps its own angle.
   Toe-off happens when the leg lifts the foot beyond that. The limit is 55
   degrees because a steeper foot barely lowers its ball as the heel rises,
   and the foot would swing abruptly. A foot that reaches the limit behind
   the hip (a trailing gait foot, not one standing on tiptoe) lets go of the
   floor over 1 cm instead of 5 cm, so it leaves the floor with its animated
   leg rather than the leg straightening to hold it.
5. **Orientation weight.** A foot turns toward its planted orientation over
   the last 15 cm above the floor, and is placed on the floor over the last
   5 cm. A swinging foot prepares for contact and lands smoothly. Turning a
   foot that is not yet planted is the ankle's own job: its blended
   orientation becomes the ankle's starting pose, and only a foot that
   carries weight holds its world orientation with the whole leg.
6. **Grounding.** The body is placed by the feet as they will be planted,
   not as the animation holds them: in a run the animation can point a
   foot's toes into the floor, and grounding on that toe would sink the
   whole body. It takes a smooth minimum (log-sum-exp, 4 mm wide) of the
   feet's lowest points rather than the lowest one, because which foot is
   lowest changes through a stride, and a plain minimum puts a kink in the
   body's height there. Feet are measured by their skin (see Exact contact),
   so planted feet start at the height they are solved to.
7. **The full-body solve.** Each foot's ankle is pulled, by its plant
   weight, toward the animated ankle blended with the planted one by that
   weight; a planted foot holds its planted orientation; soles stay above
   their surfaces. The pelvis and both legs move together. A foot that
   cannot quite reach its surface stays a little above it on a bent knee,
   and the pelvis comes down only as far as the legs' and pelvis's
   stiffness trades it off. This produces double support without a
   separate rule, and the body rises back smoothly as a foot lifts.

A lifted body, in a run's flight phase or a jump, unplants its feet through
the same weights: as the feet rise above the floor their weights fall to 0,
so lift-off and landing are continuous.

## Resting limbs

- The feet of a seated, kneeling or lying body rest on the floor where they
  can reach it. Each rests by its height above the floor after grounding:
  fully up to 8% of the figure's height, not at all from 15%, so a short
  figure's feet on a tall seat dangle. On a seat the height is taken from
  the pose as authored, before the feet reach down, and a foot reaches down
  only by its weight: taken after reaching down, every foot the leg could
  stretch to had reached the floor, and a figure on a 1.1 m beam stood half
  up with straight legs. A resting foot is held more loosely
  (2 mm) than the parts the body rests on (0.5 mm), so a foot that cannot
  reach does not lift the seat off the chair.
- A resting foot on its sole (sitting on a chair, the front foot when
  kneeling) is planned like a standing foot: level, or on its ball with the
  toes flat. Any other foot (on its instep behind a kneeling body, on its
  outer edge when sitting cross-legged, on its heel when lying) rests the
  lowest of its points on the floor: heel, ball, toe tip, the top of the
  instep, and the outer and inner edges. The full-body solve turns the ankle
  or bends the knee to put it there.
- A hand reaching for a point on the floor lies flat, palm down.

## Exact contact

Landmarks are estimates: a shoe's sole, a soldier's knee pads or a heavy
body's buttocks lie centimetres from them. The solver therefore places
contacts with the skin itself. When a rig is loaded, `analyzeSkin` in
`src/rig/rig.ts` keeps samples of the skin by region (`RigData.skin`): the
feet and hands, toes and fingers included, about one vertex per 6 mm on the
feet and 12 mm on the hands; the seat (the buttocks and the upper back of
the thighs), one per 15 mm; and the rest of the body, one per 25 mm. Each
sample records the canonical bones that move it and their weights, and the
solver skins it itself (`PoseState.skinPoint`): its position is the
weighted sum of each bone's joint plus the bone's turn from its rest pose
applied to the vertex's rest offset. Half-joint helper bones (which turn by
half their joint) are skinned by half the child's turn in their own frame,
about their own pivot. The samples match the deformed mesh: on the human
figure and the models checked, the lowest sample of each foot, hand and the
seat lies within a millimetre of the lowest vertex of the skinned mesh.

- A foot is planted, and a standing body grounded, by the lowest of its
  skin samples (a softmax-weighted mean of their heights, 0.5 mm wide, which
  stays within a width of the lowest sample however many lie near it; a
  log-sum-exp minimum sits below it by the width times the logarithm of the
  count, millimetres for the hundreds of samples of a flat sole). Every
  foot sample stays above its surface.
- A part the body rests on is a contact by its skin: the seat by the seat
  samples; a knee, the back or the front by the body samples within 7 to
  15 cm of their contact landmarks (chosen once, in the zero pose).
- Every sample keeps out of the props, the ground and (for a reaching
  hand) the body it holds, through the contact limits. Samples are grouped
  by the bone they move with most, in clusters; a group is checked only
  while it is near a shape, and a cluster's samples are skinned only when
  the cluster is. That test is repeated at every step, because a part that
  starts high can end low: a short-armed figure hugging its shins folds
  its head down to the floor.
- Loose garment cloth (vertices moved more than a quarter by the skirt
  bones of `src/rig/prepare.ts`, such as a robe's hem) is left out of every
  region: it is not what a body rests on, and a kneeling figure's robe
  would otherwise hold it off the floor. Such cloth can go through the
  floor; the body does not. A part a robe covers entirely has no samples
  and falls back to its landmarks.

An earlier version solved with landmarks, measured the deformed skin and
fed the gap back for up to four more solves. Each correction changed the
pose it had been measured on (a landing foot's offset moved its plant
weight, and so the pose measured next), and the passes had to be damped
and limited to keep a stride from oscillating. Measured in closed form
inside the solve, the contact is part of the one smooth solve, and
`solveOnRig` in `src/rig/posing.ts` is a single solve and apply.

Measured with local scripts that are not part of the repository, on 41
figures (5 body presets of the human figure and the 36 rigged models), with
gaits sampled at 200 moments per stride:

- The knee bump (the largest change of the knee's bend between neighbouring
  moments, beyond what the animated knee itself does) has a median over
  figures of 0.2 to 1.6 degrees per gait; the worst is 3.3, in the sneak.
  The staged solver the full-body solve replaced had a median of 2.7 to
  6.6 and a worst of 10.
- The knee follows the animated one within 0.1 to 0.4 degrees on average.
- Soles in contact stay within 1.5 mm of the floor through every gait
  (2.8 in the heel walk), measured on the rendered mesh.
- Standing, crouching, squatting, tiptoe and the hand-to-face poses are
  within 2 mm of the floor. Kneeling, lying and the plank are within 0.7 mm
  on every figure, sitting on a chair within 1.2, and sitting on the floor
  within 2.5.
- A palm on a table, a low table or the floor rests within 7 mm of the
  surface, above it or in it (median 1 to 2 mm). A palm on a wall falls
  short on some figures (median 17 mm, worst 48) where the wall is past the
  arm's reach. A foot on a step stands on it within 1 mm and level within
  1 degree.
- Over the 13 test scenes (56 figures), a pose audit (joint ranges, elbow
  and palm direction, hand choice, balance, spine shape, and joints pushed
  near the ends of their ranges; `natural-pose-design.md`) flags 3 figures,
  against 30 for the solver before contact limits and natural posture.
- A figure with short legs on a chair-height seat, such as the chibi preset,
  leaves its feet dangling, as it should.

## References

- Unreal Engine: [AnimNode FootPlacement](https://api.unrealengine.com/INT/PythonAPI/class/AnimNode_FootPlacement.html),
  [Control Rig Full Body IK](https://dev.epicgames.com/documentation/en-us/unreal-engine/control-rig-full-body-ik-in-unreal-engine)
- Final IK: [FullBodyBipedIK](http://www.root-motion.com/finalikdox/html/page8.html)
- S. R. Buss: [Introduction to inverse kinematics with Jacobian transpose, pseudoinverse and damped least squares methods](https://mathweb.ucsd.edu/~sbuss/ResearchWeb/ikmethods/iksurvey.pdf)
- mink (differential IK with tasks and limits): [Limits](https://kevinzakka.github.io/mink/api/limits.html)
- Soft IK (Andy Nicholas), as implemented in [Toolchefs softIkSolver](https://github.com/Toolchefs/softIkSolver)
- Vulkan tutorial: [Foot placement on uneven terrain](https://docs.vulkan.org/tutorial/latest/Advanced_glTF/Procedural_Animation_IK/04_foot_placement.html)
- Gait rockers: [Rockers and rollovers (LER)](https://lermagazine.com/?p=17081)
