// The quick pose keys 1 to 9 (the Actions panel; set in the Settings
// window). Each key holds a label and a
// pose expression (`walk`, `layer(kneel, only(wave, arms))`), so a remix
// made in the pose builder works in any scene. A key that names a pose the
// scene defines works only in scenes that define it. Kept per browser, not
// per scene.

import { lsGet, lsSet } from './storage.ts';

export interface QuickPose {
  label: string;
  /** pose expression in the pose language */
  pose: string;
}

export type QuickPoses = (QuickPose | null)[];

export const QUICK_KEY_COUNT = 9;

const LS_QUICK = 'simposer.quickPoses';

export function defaultQuickPoses(): QuickPoses {
  return [
    { label: 'Stand', pose: 'stand' },
    { label: 'Walk', pose: 'walk' },
    { label: 'Run', pose: 'run' },
    { label: 'Sit', pose: 'sit_chair' },
    { label: 'Crouch', pose: 'crouch' },
    { label: 'Kneel', pose: 'kneel' },
    { label: 'Point', pose: 'point' },
    { label: 'Wave', pose: 'wave' },
    { label: 'Arms crossed', pose: 'arms_crossed' },
  ];
}

function isQuickPose(v: unknown): v is QuickPose {
  if (typeof v !== 'object' || v === null) {
    return false;
  }
  const o = v as Record<string, unknown>;
  return typeof o['label'] === 'string' && typeof o['pose'] === 'string' && o['pose'].trim().length > 0;
}

export function loadQuickPoses(): QuickPoses {
  const raw = lsGet(LS_QUICK);
  if (raw === null) {
    return defaultQuickPoses();
  }
  try {
    const data: unknown = JSON.parse(raw);
    if (!Array.isArray(data)) {
      return defaultQuickPoses();
    }
    const out: QuickPoses = [];
    for (let i = 0; i < QUICK_KEY_COUNT; i++) {
      const v: unknown = data[i];
      out.push(isQuickPose(v) ? { label: v.label, pose: v.pose } : null);
    }
    return out;
  } catch {
    return defaultQuickPoses();
  }
}

export function saveQuickPoses(list: QuickPoses): void {
  lsSet(LS_QUICK, JSON.stringify(list.slice(0, QUICK_KEY_COUNT)));
}

/** A readable label for a pose name: `arms_crossed` -> `Arms crossed`. */
export function humanizePoseName(name: string): string {
  const s = name.replace(/_/g, ' ').trim();
  return s.length === 0 ? s : s.charAt(0).toUpperCase() + s.slice(1);
}
