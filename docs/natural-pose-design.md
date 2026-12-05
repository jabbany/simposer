# Proposal: natural posture, balance and hand placement

Status: implemented in `src/pose/solve.ts`, `src/pose/fullBody.ts` and
`src/pose/anatomy.ts` (summarised in `posing-and-contact.md`, "Natural
posture"). The sections below record how it was found, prototyped outside
`src/` and measured, round by round; "the prototype" in them is what is
now in `src/`, and "the current solver" the one it replaced. The pose
audit stays in the local, gitignored harness.

The side-by-side comparison of the test scenes showed figures that touch
what they should but are posed the way no person would stand or sit:

- seated figures off balance (the first and third workers on the beam)
- hands placed in strained ways (the man's left hand on the doorstep, the
  teller's hands on his knees at the bus stop, the diners' hands on the
  table)
- inversions: an arm twisted all the way back (the pilot at the bus stop),
  a neck turned past what a neck can do (the proposal's diner_b), hands on
  the beam (the second and fourth workers)

These are common problems for posed 3D figures. This document reviews how
illustration, ergonomics, robotics and animation tools handle them, measures
the problems with a pose audit, and proposes changes to the solver.

## How it is done elsewhere

### Illustration: line of action, weight and balance

- **Line of action.** Cartoonists and figure-drawing teachers start a pose
  from one smooth curve through the body (a C or an S), usually the spine
  continued into a leg or an arm. Guay, Cani and Ronfard formalised it for
  3D posing: a line of action fixes the shape of a chain of the skeleton,
  and the pose is solved to follow it ([The Line of Action, SIGGRAPH Asia
  2013](https://history.siggraph.org/?p=208370)). What we take from it: the
  spine's bend is shared smoothly along the chain, not taken by one joint,
  and a turn of the head carries on into the shoulders.
- **Weight and contrapposto.** A standing figure carries its weight over
  the supporting foot: the centre of gravity sits over that foot's
  footprint, the hips tilt and the shoulders counter-tilt
  ([contrapposto](https://www.britannica.com/art/contrapposto)). To stand
  on one foot the hips shift over it.

### Ergonomics and biomechanics

- **Ranges of motion.** Physiotherapy tables give normal joint ranges
  ([Physiopedia](https://www.physio-pedia.com:443/Range_of_Motion_Normative_Values),
  [WikEM](https://wikem.org/wiki/Joint_ROM_(Table))): for example, shoulder
  extension about 60 degrees, forearm pronation and supination 80 to 90
  each, wrist flexion 80, extension 70, radial deviation 20 to 25, ulnar
  deviation 30 to 40, neck rotation 60 to 80.
- **Pose-dependent limits.** Akhter and Black show that joint limits depend
  on the pose (a shoulder twists further with the arm down than overhead),
  and that a prior without that dependence allows invalid poses
  ([Pose-Conditioned Joint Angle Limits, CVPR
  2015](https://openaccess.thecvf.com/content_cvpr_2015/papers/Akhter_Pose-Conditioned_Joint_Angle_2015_CVPR_paper.pdf)).
- **Comfort.** Ergonomic posture prediction for digital humans keeps joints
  within a fraction of their range, and scores postures by how far each
  joint is from neutral (RULA, REBA). Among the postures that do a task,
  the most comfortable is the one people choose.
- **Balance.** Boulic, Mas and Thalmann add the centre of mass to inverse
  kinematics ("inverse kinetics"): its projection must stay inside the
  support polygon ([EPFL](https://infoscience.epfl.ch/record/98832)).
  Segment masses come from anthropometric tables (Winter).
- **Hand choice.** Reaching studies find people avoid crossing the body's
  midline when the other hand is free: crossing costs distance, time and
  effort ([McDermott and Himmelbach,
  2019](https://www.ncbi.nlm.nih.gov/pmc/articles/PMC6588216/)).

### Animation and robotics

- **Joint limits as swing and twist.** The elbow is a hinge; shoulder,
  wrist and hip are spherical joints whose limits are set as a swing cone
  and a twist range ([Tolani, Goswami and Badler,
  2000](https://www.ece.uvic.ca/~bctill/papers/mocap/Tolani_etal_2000.pdf)).
  Roblox's IK documentation adds a cone at the wrist because an elbow limit
  alone still lets wrists bend unnaturally
  ([Roblox](https://create.roblox.com/docs/animation/inverse-kinematics)).
- **The elbow's swivel.** With the hand placed, the arm still turns about
  the shoulder-wrist line. Tolani and Badler measure it as the swivel angle
  from a gravity-aligned reference; posture models choose it from comfort
  or minimum work (Soechting and Flanders).
- **Twist spread over the arm.** Rigging practice spreads forearm roll
  between elbow and wrist, and drives it from the hand's orientation.
- **Learned priors.** VPoser and later priors (DPoser, Neural Human Pose
  Prior) learn plausible poses from motion capture and keep IK on them. They
  need a body model and a network; Cascadeur's AutoPosing similarly predicts
  a full pose from a few points with a cascade of small networks
  ([Cascadeur](https://cascadeur.com/blog/general/ai-assistance-in-3d-character-posing-how-it-works-in-cascadeur)).
  They are the strongest option but a large dependency; the explicit model
  below needs no data and works on every rig the solver already supports.

## Pose audit

`scratch/contact-eval/audit.ts` checks a solved pose, from the output
rotations only, so it scores any solver:

| Check | What it flags |
| --- | --- |
| joint range | shoulder swung back past 60 degrees or behind and across the back; humeral twist past 95 (below 135 degrees of elevation, where the reading is stable); elbow off its hinge; wrist outside the ellipse of flexion 80, extension 70, radial 25, ulnar 40; forearm turned past 90 either way; neck, trunk and hip past their ranges. A 10 degree margin allows for passive range |
| elbow | an elbow pointing in toward the body, or up over a low arm |
| palm, fingers | a palm turned more than 60 degrees from the surface it rests on; fingers pointing back at the body on a top |
| cross-body | a hand reaching more than 10 cm (times height / 1.75) past the midline while the other hand is free |
| hand choice | the other hand is free (or resting on the leg) and its shoulder is 8 cm closer to the target, or two reaching hands have crossed targets |
| balance | the centre of mass more than 3 cm outside the hull of the skin that rests on something (and hands holding a prop), for a body that is not stepping |
| spine | spine segments bending in opposite directions, or one segment taking most of the bend |
| trunk lean | a seated trunk leaning more than 15 degrees sideways with no hand to hold it |
| drift | a limb with no goal moved more than 25 degrees from the authored pose |

`AUDIT=1 node scratch/contact-eval/scene.ts all <solver>` prints the issues
per figure. On the 13 test scenes (56 figures), before the changes below:

| | Current solver | Prototype |
| --- | --- | --- |
| Figures with issues | 19 | 16 |
| Joint range | 30 | 26 |

What it finds matches the screenshots: the doorstep man's wrist bent back
88 degrees; the pilot's upper arm twisted 174 degrees; diner_b's head turned
135 degrees on her chest; the second worker's shoulder and forearm both
twisted past 95; heads turned 85 to 105 degrees to look sideways (the
fourth and fifth workers, the teller); hands behind the back on the beam
with forearms turned 140 to 170 degrees (the sixth worker, the rooftop
figures); the crane stance and the kick in the dojo with the centre of mass
8 and 20 cm outside the standing foot.

Two of the reported problems are not joint ranges:

- **The legs on the beam** (first and third workers) were lifted by the
  prototype: dangling thighs slope down over the beam's front edge, and the
  12 mm soft-tissue allowance pushed them up. Real thighs compress over an
  edge.
- **Hands on thighs and knees** come out strained without any joint past
  its range: the hand IK points the fingers along the forearm and flares
  the elbow, and a hand "on the knee" goes to the front of the kneecap,
  which straightens the arm and hunches the shoulders.

## Design

1. **Joint ranges in the solve.** The audit's ranges become one-sided rows
   in the full-body solve (as the elbow and knee limits already are): the
   wrist ellipse and forearm turn, the shoulder's twist and swing behind,
   neck, trunk and hip. The rows are evaluated on each bone's own local
   rotation, so their Jacobians involve only that bone's three variables.
   The analytic hand orientation that starts a reach uses the same ranges
   (it capped any wrist bend at 80 degrees and the turn at 100).
2. **Comfort chooses the elbow and the hand.** The start of a reach picks
   the elbow's swivel and the hand's direction on the surface that cost the
   least: each joint's angle as a fraction of its range, squared and summed
   (the RULA idea), plus the elbow's height (an arm hangs) and a penalty
   for the elbow inside the torso. Candidates are a set of swivel angles,
   and for a palm on a surface a set of finger directions in the surface
   plane. This replaces the hand-tuned pole and the "fingers along the
   forearm" rule.
3. **A hand rests on top of a limb.** A palm placed on the figure's own
   thigh, knee or shin rests on the side of the limb that faces up, at the
   limb's surface (its capsule), not on the landmark's front.
4. **The trunk turns with the gaze.** A look-at turns the head up to a
   comfortable 50 degrees and the chest the rest, up to its range; the
   solve's neck limit does the same for the refinement.
5. **Balance.** A standing body keeps its centre of mass over the support
   (the hull of its planted soles, shrunk by a margin) as a one-sided row:
   the pelvis shifts over a single standing foot, as in contrapposto.
6. **A smooth spine.** A weak row on the difference between neighbouring
   spine segments shares a bend along the spine (a line of action rather
   than a kink).
7. **Soft tissue at a seat's edge.** A thigh may sink into the seat it sits
   on near the seat's edge by up to 40% of its own radius (measured from
   the mesh), tapering to the base 12 mm two radii in from the edge; the
   buttocks keep 12 mm.
8. **The closer hand reaches.** Before the arms are placed, a figure's two
   hand reaches whose targets are crossed swap hands, and a single reach
   moves to the other hand when that hand is free (or only resting on the
   figure's own leg) and its shoulder is clearly closer (8 cm, times height
   / 1.75), measured in the authored pose. Hand shapes and a pose's rest on
   the leg move with the hands; targets on the figure's own arms (crossed
   arms) are left alone. The solve reports what it swapped.
9. **Grips.** A target on the side of a thin upright prop (a pole, thinner
   than 12 cm) is gripped from its most comfortable side: each side around
   the pole is tried with the arm placed by comfort, sides whose forearm
   would pass through the pole cost more, and the palm may tilt 40 degrees
   from the chosen side. A palm on the body may tilt 30 degrees from the
   part's normal (the parts are round).
10. **The eyes take the last 20 degrees of a look.** The face is held toward
    a look target only beyond 20 degrees; held exactly, a look over the
    shoulder dragged the trunk round against the arms and reaches.
11. **Gaits are not balanced in place.** A pose with a `phase` parameter
    (walk, run) is an instant of motion: the solver input carries a `gait`
    flag (`isGaitPose` in `src/pose/lang/compose.ts`, set by the viewport)
    and the balance row skips it. Without the flag, balance pulled every
    gait frame over its stance foot (knee bumps up to 113 degrees).

## Prototype results

All of the design is in the prototype (`scratch/contact-eval/solvers/qp/`,
ranges in `anatomy.ts`). Weights that changed while measuring: the wrist's
extension range is 80 degrees (a hand carrying weight extends to about 90;
70 slid a figure leaning back on its hands off the beam), and the smooth
spine row tolerates 12 degrees between segments (at 6 it held a seated
trunk against a table edge it should have leaned away from).

Test scenes, 56 figures, with the scenes corrected as below:

| | Current solver | Prototype |
| --- | --- | --- |
| Figures with audit issues | 20 | 7 |
| Joints past their range | 25 | 3 (two shoulders slightly behind the back, one forearm at 100) |
| Strict skin inside props, worst | 38 mm; 8 figures over 3 mm | 12 mm; 1 figure |
| Hand reach error, worst | 22 mm | 23 mm |
| Seats off the seat | 1 figure, 10 mm | 2 figures, up to 8 mm |
| Time per figure, mean | 4.0 ms | 9.1 ms |

Gaits on six figures (100 phases each) are unchanged by the ranges,
balance and smoothing: every knee bump, pelvis jerk and stance error is the
same with them on and off. Static poses reach within 11 to 34 mm, measured
at the limb top where a palm rests on the figure's own leg.

Seen side by side (`scratch/compare/`):

- **Bus stop.** The teller sat hunched with straight arms to the fronts of
  his knees; he now sits upright, elbows bent, palms on top of his knees.
  The pilot leaned into the pole with her arm twisted 174 degrees; she now
  stands upright and grips it at chest height.
- **Beam.** The legs hang (the prototype had lifted two figures' knees over
  the beam's edge); the fourth worker turns his shoulders to look along the
  beam instead of turning his head 88 degrees.
- **Doorstep.** The man's hand on the boy's shoulder no longer bends back
  88 degrees.
- **Proposal.** diner_b's head no longer turns 135 degrees on her chest.

What is left:

- **Figures do not hold each other up.** The dipped figure is 8 cm off
  balance with nothing under her; her partner's arms are not a support.
- **A free arm can drift** where the body around it moves (the rooftop
  perch's arm, 33 degrees).
- **A seated trunk leans toward a neighbour it reaches** without a hand to
  hold it (the fifth worker, 16 degrees).
- **Sensitivity.** Scenes with many competing goals move by a centimetre or
  two with small weight changes; the one strict penetration left (12 mm)
  moved between figures as the weights were tuned.
- **Speed.** About twice the current solver.

Scene corrections (`docs/test-scenes.md`): hands crossed in the scene text
(the cook and rival_a in the diner, the dipper), a fist landing across the
body (the rooftop landing), a pole behind the pilot, a target too far
across a table (the proposal's diners), and diner_b reaching with the hand
away from the shoulder her look turns toward the table.

### Second review: shoulder twist and the dip

Side by side, the current solver read more naturally in the doorstep, the
lamppost, the beam's second worker and the dip. Measured per arm
(elevation, humeral twist, elbow swivel, forearm turn):

- **Shoulder twist** came from the comfort choice of the elbow, not from the
  ranges (turning the shoulder range off changed nothing). Three faults:
  - A stretched arm puts the elbow in the same place at every swivel, so
    the choice fell to the wrist alone and picked a twist; when the solve
    later bent the elbow, it bent up and out (the second worker's arm went
    from 79 degrees of elevation with the elbow down to 109 with it out).
    Swivels are now scored with the arm at 92% of its reach.
  - For a palm on a surface the wrist's position depends on the hand's
    orientation; the choice was made for one wrist position and kept after
    the wrist moved, which the solve escaped by twisting the arm. Each
    finger direction now sets its own wrist position before the swivels
    are scored.
  - The comfort cost scored the humeral twist against a fixed neutral,
    which rules out natural elbow-down arms (their neutral moves with the
    arm's elevation, Codman's paradox), and weighed elevation too lightly.
    The twist is no longer scored (the range rows still bound it),
    elevation counts against 90 degrees, elbow height more, the wrist
    less, and the earlier hand-tuned elbow rule is now the default the
    choice starts from, at a cost for straying from it.
- **A hand on the knee** rests between the kneecap's top and front, where
  the arm is most comfortable: the top for low knees (the teller), the
  front for high ones (the doorstep's man, whose arm folded under his chin
  with the hand on top).
- **The dip** was flattened by the balance row: each figure was pulled
  over its own feet, though they hold each other up (the dipped figure's
  trunk went from 35 degrees to 8). A figure that holds another or is held
  (`touching`, from `touchesOthers` in `src/dsl/types.ts`) is not balanced.
- **A look** turns the head up to 70 degrees before the trunk joins (at 50
  the doorstep's man twisted his chest toward the boy).

After this round, on the 56 test-scene figures: 2 with audit issues (a
seated trunk leaning toward a neighbour, one spine kink), strict skin in
props 1 mm, reaches within 29 mm, seats within 5 mm; the face and chin
reaches of the static poses are back within 34 mm, and one kneel still
sits 6 mm off the floor.

### Third review

- **Holding another figure.** A palm on another figure faces the part only
  within a cone: 60 degrees for a shoulder or back, 110 for a limb (a hand
  or wrist is held from below, above or the side). The viewport passes the
  part's name with such a target (`figurePart`); the arm starts without a
  palm orientation. Held square to the partner's hand, the proposer's
  wrist bent to its end and his elbow lifted out.
- **A look** leaves the last 20 degrees to the eyes in the start pose too,
  so the trunk joins only past 90 degrees (the doorstep's man turned his
  chest 30 degrees toward the boy; now 9).
- **A pole is held on its near side**: grip sides that put the wrist past
  the pole's axis cost more (the hand wrapped the far side, hugging it).
- **Scene corrections**: the lamppost's foot stood on the base's centre,
  7 cm from the pole (moved to the base's front); the pilot stood 25 cm
  from the pole and then inside the bench's end (now beside the bench,
  arm's length from the pole, hand at shoulder height); the daughter's
  arms kept the run's swing and 90-degree elbows under the raise (now
  set wide and nearly straight).

### Fourth review: shoulders and hands on other figures

- **Collarbones hung from the neck** in all 25 Rocketbox (3ds Max Biped)
  models, so every look or nod swung the shoulders with the head. The rig
  loader now re-parents them to the chest (`normalizeHierarchy` in
  `src/rig/prepare.ts`, as it already did for Biped thighs), for both
  solvers.
- **Shoulder girdle rhythm** (prototype, `shoulderRhythm`): above 40 degrees
  of arm elevation the collarbone rises a quarter as much as the arm (up to
  25 degrees) and comes forward with an arm reaching forward, the upper arm
  turned back so it points where it did. An arm raised overhead no longer
  pivots at a fixed shoulder point. Applied to authored arms and to each
  pass of a reach.
- **Hands on other figures** (prototype): a figure gets the bodies of the
  figures it reaches as capsules (`bodyCapsules` in `src/pose/collision.ts`,
  `SolveInput.others`, slimmed to 85%), and each hand keeps out of the figure
  its own reach is on: skin may press 8 mm in, and the push is capped at 1
  cm so a reach the scene makes impossible still wins. Figures being
  reached do not move out of the way. A target inside the other body (a
  wrist landmark sits on the joint) moves out along the part's normal, or
  toward the reaching figure for a limb held in the hand.

Hands inside other figures, test scenes: the current solver 35 mm (6
figures over 3 mm), the prototype 22 mm (most within the 8 mm skin
allowance). The dip still puts the dipper's hands short of his partner's
back (the scene overlaps their bodies).

### Fifth review: the open items

- **The dip**: the partner stood 55 cm away leaning back, putting the back
  of her head 79 cm from the dipper's shoulder; she now stands close (her
  waist at his, as in the photograph). A hand reaching another figure's
  part also starts on the part's outer side (its normal), not on the line
  from the shoulder, which ran through her body.
- **The diners**: diner_a's hand on the table was 77 cm in front of him and
  lifted him off his chair; the hands now meet at the table's middle, and
  diner_b holds his hand rather than his wrist (the wrist was past her
  seated reach).
- **The proposer's thumb in the table** was diner_a's: a flat hand's thumb
  tip stayed 12 mm in the table top with only the thumb's base free. The
  thumb's middle joint now takes part too (30 degrees), for palms on props
  only (on another figure it lifted a seated figure off her chair). Her
  offered hand is also raised clear of the table edge.
- **Kneeling**: a knee contact rests on the knee and the front of the shin
  together (a 7 cm patch at the knee let lower shin skin sink 6 mm into the
  floor while the knee was held on it); every kneel is within 0.2 mm.
- **Convergence over speed**: up to 20 final steps (was 6) when skin is
  still inside something; a scene is solved once and then viewed.

### Sixth review: the remaining open items

- **Hip twist range when sitting**: the hip's twist, read after the
  shortest swing from hanging, drifts from the anatomical twist as the
  thigh rises (as at the shoulder). A cross-legged seat read past the range
  and the limit held the seat 8 mm up; the range now widens by the
  elevation above 60 degrees. The floor sits regressed in the full harness
  came back (sit_ground -0.3 mm, sit_hug_knees 0.5 to 3 mm).
- **A sitting pelvis rolled onto one hip**: the proposal's seated woman
  rolled her pelvis 9 degrees and lifted a foot 10 mm. Her start pose sinks
  the pelvis into the seat, the solve lifts it, and on the way it settled
  in a rolled minimum that is worse under its own weights. A sitting body is
  now solved twice, once as before and once with the pelvis's roll held
  stiff (0.5 degrees per prior unit), and keeps the solve whose final cost,
  read with the plain prior and without the contact limits' multiplier
  terms, is lower. A held roll everywhere was tried and dropped: a worker on
  the beam reaching far to the side does roll his pelvis, and held, his
  palm turned away from its target. Her feet are now within 3 mm.
- **Trunk range read from the chest's up axis**: the trunk limits read the
  chest on the pelvis as YXZ Euler angles. A trunk bent, leaning and
  twisted together (the three-point landing) read as leaning 85 degrees,
  and the limit lowered that reading by bending the chest 33 degrees back
  against the rest of the spine, a visible kink. The lean is now the tilt
  of the chest's up axis out of the body's front plane, the bend its tilt
  forward or back, the twist the turn after that swing; the audit reads it
  the same way. The landing's kink is gone, and so is the dip onlooker's
  arm drift. A costlier sideways bend in the prior (by the range ratio, as
  RULA and REBA penalise side bending) was tried and dropped: it did not
  change the landing and turned sideways reaches' palms away.
- **A hand held by another figure** was approached from the reacher's
  side, and the proposer's palm met her fingertips, her fingers running
  into his hand. It is now approached from above or below (see the seventh
  review).
- **Scene placement**: see `test-scenes.md`; the scenes were restaged
  after their references in the seventh review.

### Seventh review: muscle and tendon tension

The user found the two solvers still about even: contact much better in
the prototype, but some poses over-extended (the beam's w5 arm twisted,
the proposal's diner_b arm locked straight, the landing's spine curled),
and asked whether muscle and tendon tension could distribute motion over
the body more naturally. Research:

- Optimisation-based posture prediction in ergonomics (the Santos virtual
  human, Marler, Yang and colleagues) scores "discomfort" from several
  physiological terms, and reports that no single term (joint displacement,
  discomfort or torque) predicts natural reach postures; their combination
  does.
- Passive joint moments (Riener and Edrich, 1999) follow a double
  exponential of the joint angle: near zero through the middle of the
  range, rising steeply at either end; neighbouring joints affect them
  through muscles crossing two joints.
- The neutral body posture of a body floating relaxed (NASA) gives where
  hinge muscles are slack (elbow near 90, knee near 50 degrees).

Diagnosis: the prior pulled every joint toward the start pose by a
constant per degree, with a hard wall at the range end, so between the two
every joint was equally willing, and the solve put a reach's motion where
it was geometrically cheapest. That is what "underconstrained" meant here.

**Built:**

- **Passive tension rows** (`fullBody.ts`, `anatomy.ts` *Shares): each
  joint direction's share u of its range (wrist bend and turn, shoulder
  raise and humeral turn, hip, neck, trunk, elbow and knee from their slack
  bends) costs sinh(3u) / sinh(3), weight 120. Only tension beyond the
  authored pose's is charged: the author's own extremes stay, nothing
  drifts toward a neutral, but strain the solver puts in (an arm placed for
  a reach, a head turned to a look) pays.
- **In a second pass**: from the start, strong tension steered a reach
  into turning its palm away, a minimum it could not leave. The first
  refinement now runs without it and the second, from that result, with
  it. Gaits skip it (authored cycles that reach nothing; it only roughened
  a knee).
- **A strain check in the audit**: a joint the solve pushed past 85
  percent of its range, 20 points beyond the authored pose.
- **A fist on a surface rests on its knuckles** (`solve.ts`): a fist
  reaching a floor or table was flattened into a palm laid down, the wrist
  bent to its end and the rest of the turn pushed into the forearm,
  shoulder and a twisted trunk (the landing's curl). Its palm now sits
  3.5 cm over the surface facing the body, within 50 degrees, the fist kept.
- **A held hand is held from above or below, whichever ends better**: a
  hand covering an offered hand ran its fingers into her wrist and stood
  on edge; both approaches are solved and the lower final cost kept (the
  proposer now cradles her hand from below, the classic grip). The palm
  cone on a held limb is 60 degrees (was 110; tension pushed the palm to
  that edge).
- **The scenes follow their references** (`test-scenes.md`): the beam's
  men shoulder to shoulder with the light at the left end as in the
  photograph, the proposal's diners watching as in the film, the landing
  as usually staged.

Tried and set aside: a weaker prior everywhere (no change on its own; the
landing's curl was the fist), a stiffer prior for the pelvis's roll on a
seat (now only the second of two solves compared), and tension from the
first step.

**Results** over the 56 scene figures (pose audit, strain included):

| | Figures with issues |
| --- | --- |
| Current solver | 30 (strain on 28, a joint past its range on 19 of them) |
| Prototype, no tension | 16 |
| Prototype, tension | 3 |

What remains: w1's own wrist folded to hold the cigarette at his lips,
the dojo blocker's spine lean in one segment (23 of 30 degrees), and the
homecoming mother's straight reaching arm (palm 2 degrees past the
audit's line). The full harness: static poses as before or better
(thinking's chin reach 37 to 28 mm, reach over a table 32 to 2 mm), gaits
unchanged. Gravity effort (holding torques per joint against strength)
is not built: tension alone cleared the strained figures.

## Risks

- **Limits too tight for stylised rigs** (anime, chibi). The ranges are
  angles, independent of proportions, but a rig whose zero pose differs
  from the anatomical one shifts every reading. The audit on the all-figure
  harness shows whether any model reads out of range in its rest pose.
- **Comfort picks a different elbow than an author intends.** The comfort
  choice only starts the solve; explicit joint angles on the arm still win
  (a scene that sets them has no reach).
- **Balance fights authored leans.** The row only acts on a standing body
  and only outside the support, so a lean that stays over the feet is
  untouched.
