// The user's own pose library ("my poses"): pose definitions kept in the
// browser and available in every scene, between the default library and the
// scene's own definitions (see libraryFor in src/pose/lang/library.ts). It
// is saved, imported and exported as text made of `define pose` blocks, the
// same form the scene text uses. Scenes that use these poses carry copies of
// them (src/dsl/sceneText.ts), so sharing a scene never depends on this
// library.

import { formatDefinition } from '../pose/lang/ast.ts';
import type { PoseDef } from '../pose/lang/ast.ts';
import { PoseLibrary, checkDefinition } from '../pose/lang/evaluate.ts';
import { referencedPoses } from '../pose/lang/explain.ts';
import { POSE_ALIASES, defaultPoseDefs, parsePoseLibrary, personalPoseDefs, setPersonalPoseDefs } from '../pose/lang/library.ts';
import { lsGet, lsSet } from './storage.ts';

const LS_MY_POSES = 'simposer.myPoses';

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function libraryWith(personal: PoseDef[]): PoseLibrary {
  return new PoseLibrary(defaultPoseDefs(), [], POSE_ALIASES, personal);
}

/**
 * Check definitions together. A definition that fails is left out, and the
 * check repeats, since leaving one out can break the ones that use it.
 */
function validate(defs: PoseDef[]): { ok: PoseDef[]; errors: string[] } {
  let ok = [...defs];
  const errors: string[] = [];
  for (;;) {
    const lib = libraryWith(ok);
    const good = ok.filter((d) => {
      try {
        checkDefinition(lib, d);
        return true;
      } catch (e) {
        errors.push(`${d.name}: ${errorText(e)}`);
        return false;
      }
    });
    if (good.length === ok.length) {
      return { ok, errors };
    }
    ok = good;
  }
}

/** The library as text: `define pose` blocks with a header comment. */
export function posesText(defs: PoseDef[], title: string): string {
  const lines = [`# ${title}`, '# simposer pose definitions: import them in the Poses window (L)', ''];
  for (const d of defs) {
    lines.push(...formatDefinition(d), '');
  }
  return lines.join('\n');
}

function save(): void {
  lsSet(LS_MY_POSES, posesText(personalPoseDefs(), 'my poses'));
}

/** Load the library from the browser. Returns problems with definitions that were left out. */
export function loadPersonalPoses(): string[] {
  const raw = lsGet(LS_MY_POSES);
  if (raw === null || raw.trim().length === 0) {
    setPersonalPoseDefs([]);
    return [];
  }
  try {
    const v = validate(parsePoseLibrary(raw));
    setPersonalPoseDefs(v.ok);
    return v.errors;
  } catch (e) {
    setPersonalPoseDefs([]);
    return [`my poses could not be read: ${errorText(e)}`];
  }
}

/**
 * Add definitions to the library, replacing ones of the same name in place.
 * All or nothing: returns errors and changes nothing if any definition, or
 * any pose that uses a replaced one, fails.
 */
export function addPersonalPoses(defs: PoseDef[]): string[] {
  const names = new Set(defs.map((d) => d.name));
  const byName = new Map(defs.map((d) => [d.name, d]));
  const current = personalPoseDefs();
  const next = [
    ...current.map((d) => byName.get(d.name) ?? d),
    ...defs.filter((d) => !current.some((c) => c.name === d.name)),
  ];
  const lib = libraryWith(next);
  const errors: string[] = [];
  for (const d of next) {
    try {
      checkDefinition(lib, d);
    } catch (e) {
      errors.push(names.has(d.name) ? `${d.name}: ${errorText(e)}` : `${d.name} (which uses a replaced pose): ${errorText(e)}`);
    }
  }
  if (errors.length > 0) {
    return errors;
  }
  setPersonalPoseDefs(next);
  save();
  return [];
}

export interface ImportResult {
  added: string[];
  replaced: string[];
  errors: string[];
}

/**
 * Import `define pose` blocks into the library. Definitions that fail are
 * reported and left out; the rest are added, replacing same-named ones.
 */
export function importPersonalPoses(text: string): ImportResult {
  let defs: PoseDef[];
  try {
    defs = parsePoseLibrary(text);
  } catch (e) {
    return { added: [], replaced: [], errors: [errorText(e)] };
  }
  const current = personalPoseDefs();
  const byName = new Map(defs.map((d) => [d.name, d]));
  const merged = [...current.map((d) => byName.get(d.name) ?? d), ...defs.filter((d) => !current.some((c) => c.name === d.name))];
  const v = validate(merged);
  const imported = new Set(v.ok.map((d) => d.name));
  const failedOld = current.filter((d) => !imported.has(d.name));
  if (failedOld.length > 0) {
    // an import must not break poses that were already there
    return { added: [], replaced: [], errors: [...v.errors, `importing would break ${failedOld.map((d) => d.name).join(', ')}; nothing was imported`] };
  }
  setPersonalPoseDefs(v.ok);
  save();
  const ok = defs.filter((d) => imported.has(d.name)).map((d) => d.name);
  return {
    added: ok.filter((n) => !current.some((c) => c.name === n)),
    replaced: ok.filter((n) => current.some((c) => c.name === n)),
    errors: v.errors,
  };
}

/** Poses of the library that use a pose of it. */
export function personalUsers(name: string): string[] {
  const lib = libraryWith(personalPoseDefs());
  return personalPoseDefs().filter((d) => d.name !== name && referencedPoses(lib, d).includes(name)).map((d) => d.name);
}

/** Remove a pose; refused (returns an error) while other poses of the library use it. */
export function removePersonalPose(name: string): string | null {
  const users = personalUsers(name);
  if (users.length > 0) {
    return `${name} is used by ${users.join(', ')} in my poses; remove those first`;
  }
  setPersonalPoseDefs(personalPoseDefs().filter((d) => d.name !== name));
  save();
  return null;
}
