// The scene library: every canned scene the Scene window offers, in two
// sections, the examples and the test scenes (contact and posing checks
// after classic shots).
import { EXAMPLES } from './examples.ts';
import type { Example } from './examples.ts';
import { TEST_SCENES } from './testScenes.ts';

export type SceneCategory = 'examples' | 'tests';

export interface SceneSection {
  id: SceneCategory;
  title: string;
  scenes: readonly Example[];
}

export const SCENE_SECTIONS: readonly SceneSection[] = [
  { id: 'examples', title: 'Examples', scenes: EXAMPLES },
  { id: 'tests', title: 'Test scenes', scenes: TEST_SCENES },
];

export const SCENE_LIBRARY: readonly Example[] = SCENE_SECTIONS.flatMap((s) => s.scenes);
