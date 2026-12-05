// Solve a pose and apply it to a rig.
//
// Contact is exact without measuring the deformed mesh afterwards: the
// solver places feet, the seat, knees, back and front by skin samples taken
// from the mesh when the rig is loaded (RigData.skin), skinned by the
// solver's own bones. An earlier version solved with landmark estimates,
// measured the skin, and fed the gap back for up to four more solves; those
// corrections changed the pose they were measured on, and had to be damped
// and limited to keep a stride from oscillating.

import { solvePose } from '../pose/solve.ts';
import type { SolveInput, SolveOutput } from '../pose/solve.ts';
import type { Rig } from './rig.ts';

export function solveOnRig(rig: Rig, input: SolveInput): SolveOutput {
  const out = solvePose(input);
  rig.apply(out);
  return out;
}
