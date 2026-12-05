# Test scenes

`src/app/testScenes.ts` holds thirteen scenes for checking posing and
contact by eye. They appear in the Scene window's scene library, after the
example scenes. Each is
built on a composition people widely regard as classic (a photograph, a film
shot, a comic staple), rebuilt with generic figures and box props, and uses
the bundled models rather than the human figure: Rocketbox (casual, suits,
uniforms, robes, children, a heavy build), Mixamo (soldier), VRoid (anime),
Quaternius (low-poly) and the GDQuest mannequin.

The scene sources come from a web search for iconic shots (Wikipedia, the
DGA "Shot to Remember" series, film criticism and photography sites). The
scenes borrow composition and contacts only, not a character's look.

Results below are from rendering each scene in the app and from a local
harness (gitignored) that solves every figure the way the viewport does and
measures feet, seats and lowest skin against their surfaces, skin inside
props, and reach errors.

| Scene | After | Models | Checks | Result |
| --- | --- | --- | --- | --- |
| Lunch on the beam | "Lunch atop a Skyscraper" (1932) | construction worker, man in a hoodie, heavyset office worker, bald man, man with a scarf, footballer | Six figures seated shoulder to shoulder on a 1.1 m, 30 cm deep beam, legs dangling; a hand at the mouth, a light held to a neighbour's cigarette, two men turned to talk, hands in laps | Seats within 1 mm, feet 65 to 93 cm above the street. One figure leaning back on its hands slides its seat toward the front edge |
| Doorstep | "The Kid" (1921) | man in a kurta, boy in shorts | Seat 18 cm high (deep knees), one pose on two body sizes, a hand on the chin, an arm around a much smaller figure | Both seated within 1 mm, feet flat |
| Diner face-off | the diner scene of "Heat" (1995) | businessman, businesswoman, chef | Hands on a table top, a hand at the chin, eyelines across the table, a cook's palms on a counter | Seats and reaches within 15 mm; hand skin 12 to 23 mm into the surfaces, seated bodies about 20 mm into the table or chair |
| Standing over the fallen | the 1965 Ali-Liston photograph | heavyset office worker, athlete, businessman | Lying and standing on a raised ring (the floor is a box top), a knee up, a steep downward look | Lying body within 1 mm of the ring top |
| Lamppost swing | "Singin' in the Rain" (1952) | businessman | A hand gripping a pole overhead, one foot on its base, the other leg in the air | Stands on the base with the other foot 11 cm up (after the fix below); the pole goes into the body |
| Stoop portrait | "A Great Day in Harlem" (1958) | twelve figures, adults and children | Figures standing on four step heights, a foot up on the next step, a hand on a shoulder, children seated on a 15 cm curb | Feet and seats within 1 mm |
| Bus-stop bench | the bench scenes of "Forrest Gump" (1994) | businessman, nurse, pilot | Two figures on one bench, hands on knees, a seated head turn, a hand on a pole | Within 1 mm, reaches within 16 mm |
| The proposal | the restaurant proposal in "Moonstruck" (1987) | woman with curly hair, businessman, man with a scarf, woman in a skirt, chef | A kneel beside a chair, both hands on another figure's hand and wrist, a hand to the mouth, a diner turned round in her chair with a hand on its back | Reaches within 13 mm; seated bodies about 20 mm into the table or chair |
| Rooftop landing | comic cover staging (rooftop perch, three-point landing) | anime girl, soldier in combat gear, boy | A crouch on a 1.8 m pedestal with a hand on its top, knee, foot and fist on the ground, a step back, a dutch angle | Within 2 mm |
| Dojo | the crane stance in "The Karate Kid" (1984) | athlete, mannequin, footballer, anime boy, girl, woman in jeans | One foot on a 35 cm post top with the other knee raised, a high kick, a hand on another figure's shin, arms crossed, a child pointing | Feet within 1 mm; the kicking foot goes into the blocker |
| Homecoming | "Burst of Joy" (1973) | soldier, girl in a dress, woman in jeans, two boys | Running with arms spread, an adult jogging while holding a child's hand, telephoto | Stance feet within 1 mm |
| Celebration dip | "V-J Day in Times Square" (1945) | man in a hoodie, nurse, three onlookers | One figure leaning far back on another's arm, hands on another body's back and head | Shows the limit: no support or collision between figures, so the dipped figure leans back unsupported and the bodies overlap |
| Puddle leap | Cartier-Bresson, "Behind the Gare Saint-Lazare" (1932) | low-poly businessman, low-poly woman | An airborne body with no contact at all | Both feet stay off the ground |

Two solver bugs were found with these scenes and fixed (see
`solver-review.md`): seated feet were stretched to the floor before their
rest weight was taken (the beam), and a foot reaching onto a surface did not
carry the body (the lamppost).

A second pass, checking each scene side by side against the prototype in
`environment-contact-design.md`, found scene errors and one rig bug. The
table above reflects the scenes before this pass; "Prototype results" in
that document has the numbers after it.

- **Rig: belt gear.** The construction worker sat 18 cm above the beam on
  the hammer at his belt, which the rig took as seat skin. Torso-weighted
  skin hanging well below the hip joints, or beside the thighs at belt
  height, is no longer a body or seat sample (`analyzeSkin` in
  `src/rig/rig.ts`).
- **Targets on the wrong side of the body**, which stretched arms across or
  behind the torso: the beam (a hand to the wrong neighbour's shoulder,
  crossed hand targets on the last worker), the doorstep (the man's hands),
  the bus stop (the pilot's hand on the pole) and the proposal (the
  background diners).
- **Hands on the wrong side** (found by the pose audit's hand-choice check,
  `natural-pose-design.md`): the cook's and rival_a's hands in the diner
  were crossed, the dipper held her head and back with the opposite hands
  to the photograph, the rooftop landing's fist landed across the body, and
  diner_b reached for diner_a's wrist with the hand whose shoulder her
  look turns away from the table.
- **Reachable placement**: the pilot stood with the pole behind her
  shoulder (moved beside it).
- **Staged as the references are** (a third pass; earlier fixes had moved
  figures and invented contacts to make reaches possible, which looked
  staged):
  - The beam follows the photograph: the men sit shoulder to shoulder
    (70 cm apart, they were 85 to 90), the man at the left end holds a
    cigarette to his mouth while his neighbour holds a light to it, two men
    turn to each other to talk, hands rest in laps, and the man at the
    right end holds a bottle. The hand on a neighbour's shoulder, the hands
    behind the hips and a hand on a neighbour's chin were not in the photo
    and are gone.
  - The proposal's other diners watch, as in the film, rather than hold
    hands across their table (which needed a straight arm, or a moved
    chair). One faces the couple; the other, her back to them, turns round
    in her chair with a hand on its back.
  - The three-point landing is the usual one: right foot, left knee and
    left fist down, the right arm swept back (the fist was on the side of
    the raised knee, across the body).
- **Placement**: the lamppost (post, base and dancer moved so the reach and
  the raised leg are possible), the proposal (chair, kneeling figure and
  camera), the diner (the cook's targets on the counter), standing over the
  fallen (the winner's spot) and the celebration dip (explicit onlookers
  instead of a crowd overlapping the couple).
