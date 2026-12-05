// Canned delta scripts so the pipeline can be explored without an LLM.

export interface Example {
  label: string;
  request: string;
  delta: string;
  /** apply to an empty scene instead of the current one */
  fresh: boolean;
  /**
   * A refinement of another example's scene: when the current scene has no
   * figure of this name, that example (by label) is run first.
   */
  refines?: { figure: string; example: string };
}

export const EXAMPLES: Example[] = [
  {
    label: 'Running against the crowd',
    request: 'A teenaged female running against a crowd of passers by who are walking',
    fresh: true,
    // close on the runner from her front left, where no passer-by stands
    // between her and the camera (seed 7 puts them at +15 to +63 and -76
    // degrees around her front)
    delta: `title "Against the current"
ground street
add runner model michelle body teen_female at 0 0 facing 0 pose run phase 0.3
set runner torso bend_forward 14
add_crowd passersby count 9 models xbot,soldier,michelle around runner radius 5 pose walk facing 180 seed 7
camera orbit runner azimuth -25 elevation 6 distance 5
camera lens 50mm`,
  },
  {
    label: 'Refine: hand covers face',
    request: 'raise her right hand to cover her face',
    fresh: false,
    refines: { figure: 'runner', example: 'Running against the crowd' },
    // the camera comes in on her right side, where no passer-by stands in the way
    delta: `reach runner right_hand to self.face
hand runner right flat
set runner head nod_down 10
camera orbit runner.face azimuth -35 elevation 5 distance 2.2
camera lens 50mm`,
  },
  {
    label: 'Two people talking',
    request: 'two friends chatting at a cafe table, one leaning in',
    fresh: true,
    delta: `title "Cafe"
ground plain
prop table table at 0 0
prop chair_a chair at -0.75 0 facing 90
prop chair_b chair at 0.75 0 facing -90
add mia model michelle at -0.72 0 facing 90 pose sit_chair
add leo model xbot at 0.72 0 facing -90 pose sit_chair
set mia torso bend_forward 18
reach mia right_hand to point -0.25 0.78 0.05
look mia at leo.face
look leo at mia.face
reach leo left_hand to leo.chin
camera position 0.2 1.25 2.6
camera look_at point 0 0.95 0
camera lens 50mm`,
  },
  {
    label: 'Models and poses',
    request: 'a sampling of the bundled models, each in a different pose',
    fresh: true,
    // one model from each group of the figure library (Mixamo, Rocketbox,
    // the mannequin, VRoid, Quaternius), standing poses in a row and low
    // poses in front of it, in the gaps so they hide no one. The sun comes
    // from in front of the row, to one side and fairly low, with little
    // fill: under the default sun (behind the row) every face was in shadow
    delta: `title "Models and poses"
ground grid
light azimuth 55 elevation 35 intensity 2.4 fill 0.15
add michelle model michelle at -4.4 0 facing 0 pose wave
add xbot model xbot at -3.3 0 facing 0 pose fight_stance
add businesswoman model businesswoman at -2.2 0 facing 0 pose thinking
add mannequin model mannequiny at -1.1 0 facing 0 pose cheer
add footballer model footballer at 0 0 facing 0 pose run phase 0.3
add shino model anime_girl at 1.1 0 facing 0 pose tiptoe_wave
add soldier model soldier at 2.2 0 facing 0 pose hands_on_hips
add king model lowpoly_king at 3.3 0 facing 0 pose point
add chef model chef at 4.4 0 facing 0 pose carry_bag
add boy model boy_casual at -2.35 1.3 facing 0 pose sit_ground
add hoodie model man_hoodie at -0.47 1.3 facing 0 pose kneel
add girl model girl_dress at 2.35 1.3 facing 0 pose sit_hug_knees
camera position 0 1.2 8.2
camera look_at point 0 0.85 0.3
camera lens 35mm`,
  },
];
