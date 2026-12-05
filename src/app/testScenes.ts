// Test scenes for posing and contact: compositions after well-known
// photographs, films and comics, rebuilt with generic figures and box props.
// Each stresses contacts the solver must handle (seats of every height,
// raised feet, hands on surfaces and on other figures, lying on a platform,
// airborne bodies) on a mix of the bundled models. Shown in the Scene
// window's library after the examples (sceneLibrary.ts).
// docs/test-scenes.md lists what each one checks.

import type { Example } from './examples.ts';

export const TEST_SCENES: Example[] = [
  {
    label: 'Lunch on the beam',
    request: 'workers eating lunch side by side on a high beam, legs dangling (after "Lunch atop a Skyscraper", 1932)',
    fresh: true,
    // a high narrow seat: thighs on a 0.3 m deep beam, feet hanging clear of
    // the ground. As in the photograph: shoulder to shoulder, the man at the
    // left end holding a cigarette to his mouth while his neighbour holds a
    // light to it, two men turned to talk, hands in laps, the man at the
    // right end holding a bottle
    delta: `title "Lunch on the beam"
ground street
prop beam box at 0 0 size 5.4 1.1 0.3
add w1 model construction_worker at -1.75 0.06 facing 0 pose sit_chair
add w2 model man_hoodie at -1.05 0.06 facing 0 pose sit_chair
add w3 model office_worker_heavy at -0.35 0.06 facing 0 pose sit_chair
add w4 model bald_man at 0.35 0.06 facing 0 pose sit_chair
add w5 model man_scarf at 1.05 0.06 facing 0 pose sit_chair
add w6 model footballer at 1.75 0.06 facing 0 pose sit_chair
reach w1 left_hand to self.mouth
hand w1 left grip
look w1 at point -1.66 1.76 0.27
reach w2 right_hand to point -1.66 1.76 0.27
hand w2 right grip
look w2 at w1.face
look w3 at w4.face
look w4 at w3.face
hand w6 right grip
camera position 0 1.15 7
camera look_at point 0 1.1 0
camera lens 35mm`,
  },
  {
    label: 'Doorstep',
    request: 'a man and a small boy sitting side by side on a low doorstep (after the doorstep scenes of "The Kid", 1921)',
    fresh: true,
    // a seat 18 cm high (deep knees), the same pose on two body sizes, a
    // hand to the chin, an arm around a much smaller figure's shoulder
    delta: `title "Doorstep"
ground street
prop wall wall at 0 -0.9 size 3 2.5 0.2
prop step_low step at 0 0 size 1.6 0.18 0.35
prop step_high step at 0 -0.35 size 1.6 0.36 0.35
add man model man_kurta at -0.3 0.02 facing 0 pose sit_chair
add boy model boy_shorts at 0.3 0.02 facing 0 pose sit_chair
set man torso bend_forward 25
reach man right_hand to self.right_knee
reach man left_hand to boy.right_shoulder
reach boy right_hand to self.chin
reach boy left_hand to self.left_knee
set boy torso bend_forward 20
look man at boy.face
camera position 0 0.6 3.6
camera look_at point 0 0.45 0
camera lens 45mm`,
  },
  {
    label: 'Diner face-off',
    request: 'two rivals facing each other across a diner table, a cook behind the counter (after the diner scene of "Heat", 1995)',
    fresh: true,
    // forearms and hands on a table top, a hand to the chin, eyelines across
    // the table, a standing figure's palms on a counter
    delta: `title "Diner face-off"
ground plain
prop table table at 0 0 size 0.8 0.75 0.8
prop chair_a chair at -0.65 0 facing 90
prop chair_b chair at 0.65 0 facing -90
prop counter box at 0 -2.2 size 3 1.0 0.6
add rival_a model businessman at -0.62 0 facing 90 pose sit_chair
add rival_b model businesswoman at 0.62 0 facing -90 pose sit_chair
add cook model chef at 0.4 -2.75 facing 0
set rival_a torso bend_forward 20
reach rival_a left_hand to point -0.2 0.76 -0.08
reach rival_a right_hand to point -0.17 0.76 0.08
hand rival_a both relaxed
reach rival_b left_hand to self.chin
reach rival_b right_hand to point 0.22 0.76 -0.05
look rival_a at rival_b.face
look rival_b at rival_a.face
reach cook left_hand to point 0.65 1.0 -2.35
reach cook right_hand to point 0.15 1.0 -2.35
set cook torso bend_forward 10
camera position 2.9 1.5 3.2
camera look_at point -0.1 0.85 -0.9
camera lens 32mm`,
  },
  {
    label: 'Standing over the fallen',
    request: 'a boxer standing over his knocked-down opponent in the ring, low ringside angle (after the 1965 Ali-Liston photograph)',
    fresh: true,
    // lying and standing on a raised platform (the floor is a box top), a
    // heavy body on its back with a knee up, a foot close to another body,
    // a steep downward look
    delta: `title "Standing over the fallen"
ground plain
prop ring box at 0 0 size 4.4 0.9 4.4
prop post_a pillar at -2.1 2.1 size 0.15 2.3 0.15
prop post_b pillar at 2.1 2.1 size 0.15 2.3 0.15
prop post_c pillar at -2.1 -2.1 size 0.15 2.3 0.15
prop post_d pillar at 2.1 -2.1 size 0.15 2.3 0.15
add fallen model office_worker_heavy at 0.3 0.3 facing 90 pose lie_back
set fallen right_leg raise_forward 45
set fallen right_knee bend 90
set fallen left_arm raise_sideways 110
set fallen left_elbow bend 70
add winner model athlete_woman at -1.05 0.75 facing 120 pose fight_stance
set winner torso bend_forward 15
look winner at fallen.face
add ref model businessman at 1.6 -1.2 facing -120
camera position -0.6 1.05 3.6
camera look_at point 0 1.3 0
camera lens 24mm`,
  },
  {
    label: 'Lamppost swing',
    request: 'a dancer swinging out from a lamppost, one foot on its base, the other leg out (after "Singin\' in the Rain", 1952)',
    fresh: true,
    // a hand gripping a vertical pole overhead, one foot on a small raised
    // base while the other leg is in the air, the body leaning out
    delta: `title "Lamppost swing"
ground street
prop post pillar at 0 -0.14 size 0.14 3.6 0.14
prop base box at 0 0 size 0.5 0.4 0.5
prop curb box at 0 -0.6 size 10 0.15 0.3
prop shop wall at 0 -3 size 10 3 0.2
add dancer model businessman at 0.42 0.05 facing 0 pose stand
reach dancer right_hand to point 0.07 1.95 -0.14
hand dancer right grip
reach dancer right_foot to point 0.08 0.4 0.1
set dancer left_leg raise_sideways 40
set dancer left_ankle point 30
set dancer left_arm raise_sideways 95
hand dancer left open
set dancer head nod_down -25
set dancer hips lean_left 8
camera position 1.2 1.2 5.0
camera look_at point 0.2 1.2 0
camera lens 35mm`,
  },
  {
    label: 'Stoop portrait',
    request: 'a big group portrait on a brownstone stoop, children sitting on the curb in front (after "A Great Day in Harlem", 1958)',
    fresh: true,
    // many figures standing at stepped heights, a foot up on the next step,
    // a hand on a neighbour's shoulder, children sitting on a 15 cm curb,
    // one hugging her knees
    delta: `title "Stoop portrait"
ground street
prop facade wall at 0 -2.2 size 9 5 0.3
prop step1 step at 0 -0.4 size 3 0.18 0.35
prop step2 step at 0 -0.75 size 3 0.36 0.35
prop step3 step at 0 -1.1 size 3 0.54 0.35
prop step4 step at 0 -1.6 size 3 0.72 0.65
prop curb box at 0 1.6 size 9 0.15 0.3
add top_a model businessman at -0.6 -1.6 facing 0 pose arms_crossed
add top_b model pilot at 0.15 -1.6 facing 0 pose hands_on_hips
add top_c model doctor at 0.9 -1.65 facing 0
add mid_a model man_scarf at -1.0 -1.1 facing 0
add mid_b model nurse at 0.5 -1.1 facing 0
add low_a model office_worker_heavy at -0.3 -0.42 facing 0
reach low_a left_foot to step2
add low_b model woman_jeans at 1.1 -0.4 facing 0
reach mid_b left_hand to top_c.right_shoulder
add street_a model firefighter at -2.0 0.4 facing 20
add street_b model woman_skirt at 2.0 0.5 facing -20 pose thinking
add kid_a model girl_casual at -0.6 1.62 facing 0 pose sit_chair
add kid_b model boy_casual at 0 1.62 facing 0 pose sit_chair
add kid_c model girl_dress at 0.6 1.62 facing 0 pose sit_chair
reach kid_b left_hand to self.left_knee
reach kid_b right_hand to self.right_knee
camera position 0 2.2 9.5
camera look_at point 0 1.0 0
camera lens 40mm`,
  },
  {
    label: 'Bus-stop bench',
    request: 'strangers sharing a bus-stop bench, one standing with a hand on the pole (after the bench scenes of "Forrest Gump", 1994)',
    fresh: true,
    // several figures on one seat, backs near a backrest, hands on own
    // knees, a seated head turned to a neighbour, a hand on a vertical pole
    delta: `title "Bus-stop bench"
ground street
prop bench bench at 0 0 size 2.0 0.45 0.45
prop backrest wall at 0 -0.3 size 2.0 0.95 0.08
prop pole pillar at 1.5 0.55 size 0.08 2.6 0.08
add teller model businessman at -0.6 0.04 facing 0 pose sit_chair
add nurse model nurse at 0.15 0.04 facing 0 pose sit_chair
add waiting model pilot at 1.05 0.5 facing 0
reach teller left_hand to self.left_knee
reach teller right_hand to self.right_knee
look teller at nurse.face
reach nurse right_hand to self.chest
hand nurse right grip
set nurse head nod_down 30
reach waiting left_hand to point 1.46 1.4 0.55
hand waiting left grip
camera position 0.3 1.0 4.2
camera look_at point 0.3 0.75 0
camera lens 45mm`,
  },
  {
    label: 'The proposal',
    request: 'a man proposing on one knee beside a seated woman in a restaurant, diners watching (after the restaurant proposal of "Moonstruck", 1987)',
    fresh: true,
    // a kneel beside a chair, hands holding another figure's hand, a hand to
    // own mouth, a standing waiter; as in the film the other diners watch,
    // one turned round in her chair with a hand on its back
    delta: `title "The proposal"
ground plain
prop table_a table at 0 0 size 0.8 0.75 0.8
prop chair_a chair at 0 0.75 facing 90
prop table_b table at -2.2 -0.6 size 0.8 0.75 0.8
prop chair_b chair at -2.85 -0.6 facing 90
prop chair_c chair at -1.55 -0.6 facing -90
add her model woman_curly at 0.03 0.75 facing 90 pose sit_chair
set her left_arm raise_forward 62
set her left_elbow bend 25
add him model businessman at 0.85 0.8 facing -90 pose kneel
reach him right_hand to her.left_hand
reach him left_hand to her.left_wrist
reach her right_hand to self.mouth
look him at her.face
look her at him.face
add diner_a model man_scarf at -2.82 -0.6 facing 90 pose sit_chair
add diner_b model woman_skirt at -1.58 -0.6 facing -90 pose sit_chair
reach diner_a right_hand to point -2.5 0.76 -0.45
reach diner_b right_hand to point -1.86 0.76 -0.7
reach diner_b left_hand to point -1.32 0.9 -0.48
look diner_a at her.face
look diner_b at him.face
add waiter model chef at 1.6 -0.6 facing -110
set waiter right_arm raise_forward 70
set waiter right_elbow bend 80
hand waiter right flat
look waiter at him.face
camera position 0.6 1.05 3.4
camera look_at point 0.4 0.7 0.7
camera lens 40mm`,
  },
  {
    label: 'Rooftop landing',
    request: 'a hero crouched on a rooftop pedestal while another lands on one knee and a bystander backs away; worm\'s-eye dutch angle (comic cover staging)',
    fresh: true,
    // a crouch on a small high box with a hand on its top, a three-point
    // landing (knee, foot and fist on the ground), an off-balance retreat
    delta: `title "Rooftop landing"
ground plain
prop parapet wall at 0 -2.2 size 8 1.0 0.3
prop pedestal box at -1.8 -1.1 size 0.8 1.8 0.8
prop vent box at 2.4 -1.4 size 0.6 0.5 0.6
add perch model anime_girl at -1.8 -1.1 facing 30 pose crouch
reach perch right_hand to point -1.7 1.8 -0.9
add landing model soldier_modern at 0 0 facing 0 pose kneel
look perch at landing.face
reach landing left_hand to point 0.2 0 0.3
hand landing left fist
set landing right_arm raise_sideways 60
set landing right_arm raise_forward -40
set landing head nod_down -15
add bystander model boy_casual at 1.8 0.3 facing -60 pose fight_stance
set bystander torso bend_forward -15
set bystander left_arm raise_forward 70
set bystander right_arm raise_forward 70
hand bystander both open
camera position 0.4 0.3 3.4
camera look_at point -0.2 1.2 -0.6
camera lens 20mm
camera roll 12`,
  },
  {
    label: 'Dojo',
    request: 'a student balancing in a crane stance on a post while two others spar, a kick blocked by a forearm (after the crane stance in "The Karate Kid", 1984)',
    fresh: true,
    // one foot on a small post top with the other knee raised, a high kick,
    // a hand on another figure's shin, arms crossed, a child pointing
    delta: `title "Dojo"
ground plain
prop post box at -2.4 0 size 0.35 1.0 0.35
prop wall wall at 0 -2.5 size 8 2.5 0.2
prop bench bench at 2.6 -1.6 size 1.6 0.45 0.4
add crane model athlete_woman at -2.4 0 facing 0 pose stand
set crane right_leg raise_forward 85
set crane right_knee bend 95
set crane right_ankle point 40
set crane left_arm raise_sideways 120
set crane right_arm raise_sideways 120
set crane left_wrist bend 60
set crane right_wrist bend 60
add mentor model mannequiny at -3.6 -0.8 facing 30 pose arms_crossed
add kicker model footballer at -0.3 0 facing 90 pose fight_stance
set kicker right_leg raise_forward 95
set kicker right_knee bend 10
set kicker torso bend_forward -20
add blocker model anime_boy at 0.75 0 facing -90 pose fight_stance
reach blocker left_hand to kicker.right_shin
add ref model girl_casual at 1.0 -1.4 facing -150 pose point
add fan model woman_jeans at 2.2 -1.62 facing 0 pose sit_chair
camera position 0 1.0 6.2
camera look_at point -0.6 1.0 0
camera lens 32mm`,
  },
  {
    label: 'Homecoming',
    request: 'a soldier coming home, his daughter running to him with arms wide, the family behind; long lens (after "Burst of Joy", 1973)',
    fresh: true,
    // a run with arms spread, a child's hand held by a jogging adult, very
    // different heights, telephoto compression
    delta: `title "Homecoming"
ground plain
add father model soldier at 0 3 facing 180 pose walk phase 0.1
set father left_arm raise_sideways 40
set father right_arm raise_sideways 40
add daughter model girl_dress at 0.3 -0.5 facing 0 pose run phase 0.35
set daughter left_arm raise_sideways 105
set daughter right_arm raise_sideways 105
set daughter left_arm raise_forward 25
set daughter right_arm raise_forward 25
set daughter left_arm twist_out 0
set daughter right_arm twist_out 0
set daughter left_elbow bend 15
set daughter right_elbow bend 15
hand daughter both open
look daughter at father.face
add mother model woman_jeans at -0.9 -3 facing 0 pose jog phase 0.6
add son model boy_casual at -0.45 -3 facing 0 pose jog phase 0.1
reach mother left_hand to son.right_hand
add brother model boy_shorts at 1.0 -2.3 facing 0 pose run phase 0.8
camera position 1.2 1.5 10
camera look_at point 0.2 1.0 -0.5
camera lens 105mm
camera aperture f/2.8
camera focus daughter`,
  },
  {
    label: 'Celebration dip',
    request: 'a couple kissing in a deep dip in the street at a victory celebration, bystanders around (after "V-J Day in Times Square", 1945)',
    fresh: true,
    // one figure leaning far back on another's arm: hands on another body's
    // back and head, faces close together. Stresses a body held up by
    // another figure, which the solver does not model (each figure stands
    // on its own feet)
    delta: `title "Celebration dip"
ground street
add dipper model man_hoodie at -0.15 0 facing 90 pose stand
set dipper left_leg raise_forward 25
set dipper left_knee bend 30
set dipper right_leg raise_forward -15
set dipper torso bend_forward 30
add dipped model nurse at 0.22 0 facing -90 pose stand
set dipped torso bend_forward -35
set dipped hips bend_forward -15
set dipped left_knee bend 35
set dipped left_leg raise_forward 30
reach dipper left_hand to dipped.back_of_head
reach dipper right_hand to dipped.lower_back
look dipper at dipped.face
look dipped at dipper.face
add onlooker_a model businessman at -1.6 -2.2 facing 20 pose cheer
add onlooker_b model woman_skirt at 0.9 -2.6 facing -10 pose arms_crossed
add onlooker_c model pilot at 2.1 -1.8 facing -40 pose point
camera position 0.1 1.2 3.8
camera look_at point 0.1 1.05 0
camera lens 40mm`,
  },
  {
    label: 'Puddle leap',
    request: 'a man frozen mid-leap over a flooded yard beside a plank (after Cartier-Bresson\'s "Behind the Gare Saint-Lazare", 1932)',
    fresh: true,
    // an airborne body with no contact at all: the feet must stay off the
    // ground and the solver must not pull them down
    delta: `title "Puddle leap"
ground plain
prop plank box at -1.6 0 size 2.0 0.06 0.4
prop stone box at 0.9 0.1 size 0.4 0.05 0.4
prop fence wall at 0 -3.5 size 10 2 0.1
add leaper model lowpoly_businessman at 0 0 facing 90 pose jump
set leaper left_leg raise_forward 35
set leaper left_knee bend 5
set leaper left_ankle point -20
set leaper right_leg raise_forward -45
set leaper right_knee bend 90
set leaper left_arm raise_sideways 30
set leaper right_arm raise_sideways 30
add watcher model lowpoly_woman at -3 -3 facing 20
camera position 0 1.0 7
camera look_at point 0 0.9 0
camera lens 50mm`,
  },
];
