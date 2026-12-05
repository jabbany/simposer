// The quick keys 1 to 9 as a setting (the Settings window): a tile per key,
// which takes a pose dropped on it, and an editor for the key's label and
// pose expression. The keys themselves are pressed on the keyboard or on the
// Actions panel (hud.ts).

import { formatPoseExpr, parsePoseExpr, poseName } from '../pose/lang/ast.ts';
import type { PoseExpr } from '../pose/lang/ast.ts';
import { evaluatePose } from '../pose/lang/evaluate.ts';
import type { PoseLibrary } from '../pose/lang/evaluate.ts';
import { decomposeRemix } from '../pose/lang/remix.ts';
import { QUICK_KEY_COUNT, humanizePoseName } from '../app/quickPoses.ts';
import type { QuickPose, QuickPoses } from '../app/quickPoses.ts';
import { h } from './dom.ts';
import { bindPoseDrop } from './poseGallery.ts';

export interface QuickKeyHost {
  getQuickPoses(): QuickPoses;
  setQuickPose(index: number, qp: QuickPose | null): void;
  resetQuickPoses(): void;
  /** the poses a key may name: the library with the scene's own poses */
  library(): PoseLibrary;
  /** put a pose on the Poses window's stage and open it */
  openInPoses(pose: string): void;
  /** draw the editor again (after choosing a key to edit) */
  rerender(): void;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export class QuickKeyEditor {
  private readonly host: QuickKeyHost;
  /** the key being edited (0 for key 1), or null */
  editing: number | null = null;

  constructor(host: QuickKeyHost) {
    this.host = host;
  }

  /** The key tiles, the editor of the key being edited, and a reset. */
  render(): HTMLElement {
    return h('div', { class: 'qk-settings' },
      this.row(),
      this.editing !== null ? this.editor(this.editing) : null,
      h('div', { class: 'row' }, h('button', {
        class: 'small',
        onclick: () => {
          this.editing = null;
          this.host.resetQuickPoses();
        },
      }, 'Reset all keys to defaults')));
  }

  private row(): HTMLElement {
    const qps = this.host.getQuickPoses();
    const row = h('div', { class: 'qk-row' });
    for (let i = 0; i < QUICK_KEY_COUNT; i++) {
      const qp = qps[i] ?? null;
      const tile = h('button', {
        class: `qk-tile${qp === null ? ' empty' : ''}${this.editing === i ? ' active' : ''}`,
        title: qp === null ? `Key ${i + 1} is empty: click to give it a pose, or drop a pose here` : `${qp.label}: ${qp.pose}\nClick to edit; drop a pose here to replace it`,
        onclick: () => {
          this.editing = this.editing === i ? null : i;
          this.host.rerender();
        },
      }, h('span', { class: 'k' }, String(i + 1)), qp?.label ?? 'empty');
      bindPoseDrop(tile, (dropped) => this.host.setQuickPose(i, dropped));
      row.append(tile);
    }
    return row;
  }

  private check(text: string): { expr: PoseExpr | null; error: string | null } {
    try {
      const expr = parsePoseExpr(text);
      evaluatePose(this.host.library(), expr);
      return { expr, error: null };
    } catch (e) {
      return { expr: null, error: errorText(e) };
    }
  }

  private editor(i: number): HTMLElement {
    const qp = this.host.getQuickPoses()[i] ?? null;
    const label = h('input', { type: 'text', value: qp?.label ?? '', placeholder: 'shown on the key', 'aria-label': `Label of key ${i + 1}` });
    const pose = h('input', { type: 'text', class: 'mono', value: qp?.pose ?? '', placeholder: 'walk(phase = 0.3)', 'aria-label': `Pose of key ${i + 1}` });
    const err = h('div', { class: 'errors' });
    const save = (): void => {
      const text = pose.value.trim();
      if (text.length === 0) {
        this.editing = null;
        this.host.setQuickPose(i, null);
        return;
      }
      const r = this.check(text);
      if (r.expr === null) {
        err.textContent = r.error ?? 'not a pose';
        return;
      }
      const base = decomposeRemix(this.host.library(), r.expr)?.base ?? poseName(r.expr);
      const lbl = label.value.trim();
      this.editing = null;
      this.host.setQuickPose(i, { label: lbl.length > 0 ? lbl : humanizePoseName(base), pose: formatPoseExpr(r.expr) });
    };
    for (const input of [label, pose]) {
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          save();
        }
      });
    }
    return h('div', { class: 'qk-editor' },
      h('div', { class: 'field' }, h('label', {}, `key ${i + 1} label`), label),
      h('div', { class: 'field' }, h('label', {}, 'pose'), pose),
      err,
      h('div', { class: 'row' },
        h('button', { class: 'small primary', onclick: save }, 'Save'),
        qp !== null ? h('button', {
          class: 'small',
          title: 'Put this key\'s pose on the Poses window\'s stage, to build on it',
          onclick: () => this.host.openInPoses(qp.pose),
        }, 'Open in Poses') : null,
        h('button', {
          class: 'small',
          onclick: () => {
            this.editing = null;
            this.host.setQuickPose(i, null);
          },
        }, 'Clear'),
        h('button', {
          class: 'small',
          onclick: () => {
            this.editing = null;
            this.host.rerender();
          },
        }, 'Close')));
  }
}
