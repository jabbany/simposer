// The figure window (key C): a preview of the selected figure in its current
// pose with that figure's editing controls, and a figure library: the scene's
// figures, every body type of the human figure, the rigged models, and the
// import of custom models. See docs/interface.md.
//
// Choosing a library entry previews it (in the selected figure's pose, when
// there is one), and the action bar below offers what it can do: load a
// figure of the scene into the window, replace the selected figure's body
// with the entry, or add the entry as a new figure. Every change goes through
// the DSL, so it can be undone.

import { bodyParams } from '../dsl/geometry.ts';
import type { Figure, SceneDoc } from '../dsl/types.ts';
import { BODY_PRESETS } from '../dsl/vocab.ts';
import type { Effector } from '../dsl/vocab.ts';
import { formatDefinition, formatPoseExpr } from '../pose/lang/ast.ts';
import type { PoseExpr } from '../pose/lang/ast.ts';
import { libraryFor, personalPoseDefs } from '../pose/lang/library.ts';
import { DEFAULT_VIEW, previewKey } from '../render/poseRenderer.ts';
import type { FigureEdits, PoseRenderer, PreviewFigure, PreviewView } from '../render/poseRenderer.ts';
import { creditText } from '../rig/catalog.ts';
import type { Catalog } from '../rig/catalog.ts';
import { humanizePoseName } from '../app/quickPoses.ts';
import { h } from './dom.ts';

/** An entry of the figure library. */
export type LibraryItem =
  | { kind: 'scene'; id: string }
  /** the human figure with a body type */
  | { kind: 'body'; body: string }
  /** a rigged model of the catalog */
  | { kind: 'model'; model: string };

export interface FigureWindowHost {
  readonly catalog: Catalog;
  readonly renderer: PoseRenderer;
  getDoc(): SceneDoc;
  selectedFigure(): Figure | undefined;
  selectFigure(id: string): void;
  /** draw the selected figure's editing controls (or a prompt to select one) */
  renderControls(el: HTMLElement): void;
  /** give a figure the entry's model and body; returns error messages */
  replaceFigure(id: string, item: LibraryItem): string[];
  /** add the entry as a new figure; returns error messages */
  addFigure(item: LibraryItem): string[];
  pickModelFile(): void;
  removeModel(id: string): void;
}

interface Subject {
  fig: PreviewFigure;
  pose: PoseExpr;
  edits: FigureEdits | null;
  label: string;
}

const STAND: PoseExpr = { k: 'word', w: 'stand' };
const THUMB_W = 176;
const THUMB_H = 208;

function sameItem(a: LibraryItem | null, b: LibraryItem | null): boolean {
  return a !== null && b !== null && JSON.stringify(a) === JSON.stringify(b);
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** A figure's own edits that a preview can show (see FigureEdits). */
export function figureEdits(f: Figure): FigureEdits {
  const selfReaches: Partial<Record<Effector, string>> = {};
  for (const [eff, t] of Object.entries(f.reaches) as [Effector, Figure['reaches'][Effector]][]) {
    if (t !== undefined && t.kind === 'part' && t.figure === f.id) {
      selfReaches[eff] = t.part;
    }
  }
  return { joints: f.joints, hands: f.hands, selfReaches };
}

export class FigureWindow {
  private readonly host: FigureWindowHost;
  /** the library entry chosen (clicked) */
  private chosen: LibraryItem | null = null;
  /** the entry under the pointer, previewed for a moment */
  private hover: LibraryItem | null = null;
  private hoverTimer = 0;
  private view: PreviewView = { ...DEFAULT_VIEW };
  private drawToken = 0;
  private refreshTimer = 0;

  private readonly root: HTMLElement;
  private readonly stageWrap: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly stageLabel: HTMLElement;
  private readonly stageError: HTMLElement;
  private readonly prompt: HTMLElement;
  private readonly controls: HTMLElement;
  private readonly lib: HTMLElement;
  private readonly actions: HTMLElement;

  private readonly thumbs = new Map<string, string>();
  private thumbQueue: { key: string; item: LibraryItem }[] = [];
  private thumbBusy = false;

  constructor(host: FigureWindowHost) {
    this.host = host;
    this.canvas = h('canvas', { class: 'stage-canvas', 'aria-label': 'Preview of the figure; drag to turn it, wheel to zoom' });
    this.stageLabel = h('div', { class: 'stage-label' });
    this.stageError = h('div', { class: 'stage-error' });
    this.prompt = h('div', { class: 'fw-prompt hidden' });
    this.stageWrap = h('div', { class: 'stage-wrap fw-stage' }, this.canvas, this.stageLabel, this.stageError, this.prompt,
      h('div', { class: 'stage-hint' }, 'drag to turn, wheel to zoom, double-click to reset'));
    this.controls = h('div', { class: 'fw-controls' });
    this.lib = h('div', { class: 'fw-lib' });
    this.actions = h('div', { class: 'fw-actions' });
    this.root = h('div', { class: 'figwin' },
      h('div', { class: 'fw-main' }, this.stageWrap, this.controls),
      this.lib,
      this.actions);
    this.bindStage();
  }

  // ------------------------------------------------------------ rendering

  /** Draw the whole window into its body. */
  render(body: HTMLElement, _force: boolean): void {
    if (!body.contains(this.root)) {
      body.replaceChildren(this.root);
    }
    this.validateChoice();
    this.renderLibrary();
    this.renderActions();
    const scroll = this.controls.scrollTop;
    this.controls.replaceChildren();
    this.host.renderControls(this.controls);
    this.controls.scrollTop = scroll;
    this.drawStage();
  }

  /**
   * The scene changed while the window kept its controls (a slider of its
   * own being dragged): redraw the preview now, and the library a little
   * later, when the figure has settled.
   */
  update(): void {
    this.drawStage();
    window.clearTimeout(this.refreshTimer);
    this.refreshTimer = window.setTimeout(() => {
      this.validateChoice();
      this.renderLibrary();
      this.renderActions();
    }, 400);
  }

  private validateChoice(): void {
    const c = this.chosen;
    const doc = this.host.getDoc();
    if (c !== null && ((c.kind === 'scene' && !doc.figures.some((f) => f.id === c.id)) || (c.kind === 'model' && this.host.catalog.get(c.model) === undefined))) {
      this.chosen = null;
    }
  }

  private fill(col: HTMLElement, ...nodes: (Node | null)[]): void {
    const scroll = col.scrollTop;
    col.replaceChildren(...nodes.filter((n): n is Node => n !== null));
    col.scrollTop = scroll;
  }

  // ------------------------------------------------------------ entries

  private sceneFigure(id: string): Figure | undefined {
    return this.host.getDoc().figures.find((f) => f.id === id);
  }

  private itemLabel(item: LibraryItem): string {
    switch (item.kind) {
      case 'scene':
        return item.id;
      case 'body':
        return humanizePoseName(item.body);
      case 'model':
        return this.host.catalog.get(item.model)?.label ?? item.model;
    }
  }

  private itemDescription(item: LibraryItem): string {
    switch (item.kind) {
      case 'scene': {
        const f = this.sceneFigure(item.id);
        return f === undefined ? '' : `${this.host.catalog.get(f.model)?.label ?? f.model}, ${f.body.replace(/_/g, ' ')} body`;
      }
      case 'body':
        return `Human figure: ${BODY_PRESETS.find((b) => b.name === item.body)?.description ?? item.body}`;
      case 'model': {
        const e = this.host.catalog.get(item.model);
        if (e === undefined) {
          return '';
        }
        return e.credit !== null ? `${e.description}. ${creditText(e.credit)}` : e.description;
      }
    }
  }

  /** The figure an entry stands for, in its own pose (scene figures) or standing. */
  private itemFigure(item: LibraryItem): Subject | null {
    switch (item.kind) {
      case 'scene': {
        const f = this.sceneFigure(item.id);
        return f === undefined ? null : { fig: { model: f.model, body: bodyParams(f) }, pose: f.pose, edits: figureEdits(f), label: f.id };
      }
      case 'body':
        return { fig: { model: 'human', body: bodyParams({ body: item.body, bodyOverrides: {} }) }, pose: STAND, edits: null, label: this.itemLabel(item) };
      case 'model': {
        const e = this.host.catalog.get(item.model);
        return e === undefined ? null : { fig: { model: e.id, body: bodyParams({ body: e.defaultBody, bodyOverrides: {} }) }, pose: STAND, edits: null, label: e.label };
      }
    }
  }

  /** What the preview shows: the entry under the pointer or chosen, else the selected figure. */
  private subject(): Subject | null {
    const sel = this.host.selectedFigure();
    const c = this.chosen;
    const item = this.hover ?? (c !== null && !(c.kind === 'scene' && c.id === sel?.id) ? c : null);
    if (item !== null) {
      const s = this.itemFigure(item);
      if (s === null) {
        return null;
      }
      if (item.kind !== 'scene' && sel !== undefined) {
        // a body type or model is shown in the selected figure's pose, as Replace would make it
        return { ...s, pose: sel.pose, edits: figureEdits(sel), label: `${s.label} in ${sel.id}'s pose` };
      }
      return item.kind === 'scene' && item.id !== sel?.id ? { ...s, label: `${s.label} (not loaded)` } : s;
    }
    return sel !== undefined ? this.itemFigure({ kind: 'scene', id: sel.id }) : null;
  }

  private libVersion(): string {
    return [...personalPoseDefs(), ...this.host.getDoc().poses].map((d) => formatDefinition(d).join('\n')).join('\n');
  }

  private poseKey(s: Subject, version: string): string {
    return `${formatPoseExpr(s.pose)}|${JSON.stringify(s.edits)}|${version.length}:${hashText(version)}`;
  }

  // ------------------------------------------------------------ stage

  private bindStage(): void {
    let drag: { x: number; y: number; id: number } | null = null;
    this.canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.altKey) {
        return;
      }
      drag = { x: e.clientX, y: e.clientY, id: e.pointerId };
      this.canvas.setPointerCapture(e.pointerId);
    });
    this.canvas.addEventListener('pointermove', (e) => {
      if (drag === null || e.pointerId !== drag.id) {
        return;
      }
      this.view.yaw -= (e.clientX - drag.x) * 0.6;
      this.view.pitch = Math.max(-15, Math.min(75, this.view.pitch + (e.clientY - drag.y) * 0.4));
      drag = { x: e.clientX, y: e.clientY, id: drag.id };
      this.drawStage();
    });
    const end = (): void => {
      drag = null;
    };
    this.canvas.addEventListener('pointerup', end);
    this.canvas.addEventListener('pointercancel', end);
    this.canvas.addEventListener('dblclick', () => {
      this.view = { ...DEFAULT_VIEW };
      this.drawStage();
    });
    this.canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.view.zoom = Math.max(0.5, Math.min(3, this.view.zoom * (e.deltaY > 0 ? 0.92 : 1.08)));
      this.drawStage();
    }, { passive: false });
    new ResizeObserver(() => {
      const dpr = Math.min(2, window.devicePixelRatio);
      const w = Math.round(this.canvas.clientWidth * dpr);
      const hgt = Math.round(this.canvas.clientHeight * dpr);
      if (w > 0 && hgt > 0 && (w !== this.canvas.width || hgt !== this.canvas.height)) {
        this.canvas.width = w;
        this.canvas.height = hgt;
        this.drawStage();
      }
    }).observe(this.canvas);
  }

  /** Show the figure of the moment on the stage, or ask for one. */
  private drawStage(): void {
    const s = this.subject();
    const token = ++this.drawToken;
    if (s === null) {
      this.renderPrompt();
      this.stageLabel.textContent = '';
      this.stageError.textContent = '';
      this.canvas.getContext('2d')?.clearRect(0, 0, this.canvas.width, this.canvas.height);
      return;
    }
    this.prompt.classList.add('hidden');
    this.stageLabel.textContent = s.label;
    const renderer = this.host.renderer;
    const version = this.libVersion();
    void renderer.load(s.fig).then((key) => {
      if (token !== this.drawToken || this.canvas.width === 0) {
        return;
      }
      renderer.pin(key);
      renderer.activate(key);
      let msg = '';
      try {
        renderer.pose(libraryFor(this.host.getDoc().poses), s.pose, this.poseKey(s, version), s.edits);
      } catch (e) {
        msg = errorText(e);
      }
      this.stageError.textContent = msg;
      renderer.draw(this.canvas, this.view);
    }).catch((e: unknown) => {
      if (token === this.drawToken) {
        this.stageError.textContent = errorText(e);
      }
    });
  }

  private renderPrompt(): void {
    const figs = this.host.getDoc().figures;
    this.prompt.replaceChildren(
      h('p', {}, 'No figure selected.'),
      h('p', { class: 'muted' }, figs.length > 0
        ? 'Click a figure in the scene, pick one here, or choose a body type or model in the library to add one.'
        : 'This scene has no figures yet: choose a body type or model in the library and add it.'),
    );
    if (figs.length > 0) {
      this.prompt.append(h('div', { class: 'btns' }, ...figs.slice(0, 24).map((f) => h('button', { class: 'small', onclick: () => this.host.selectFigure(f.id) }, f.id))));
    }
    this.prompt.classList.remove('hidden');
  }

  // ------------------------------------------------------------ library

  private renderLibrary(): void {
    const doc = this.host.getDoc();
    const sel = this.host.selectedFigure();
    const version = this.libVersion();
    const sections: (Node | null)[] = [h('h3', {}, 'Figure library')];
    if (doc.figures.length > 0) {
      sections.push(h('h4', {}, 'In this scene'), h('div', { class: 'card-grid' },
        ...doc.figures.map((f) => this.card({ kind: 'scene', id: f.id }, version, f.id === sel?.id))));
    }
    sections.push(h('h4', {}, 'Human figure: body types'), h('div', { class: 'card-grid' },
      ...BODY_PRESETS.map((b) => this.card({ kind: 'body', body: b.name }, version, false))));
    // rigged models under their manifest groups, in the order the groups first appear
    const groups = new Map<string, string[]>();
    for (const e of this.host.catalog.entries) {
      if (e.kind !== 'human') {
        groups.set(e.group, [...(groups.get(e.group) ?? []), e.id]);
      }
    }
    for (const [group, ids] of groups) {
      sections.push(h('h4', {}, group), h('div', { class: 'card-grid' },
        ...ids.map((id) => this.card({ kind: 'model', model: id }, version, false))));
    }
    const zone = h('div', { class: 'dropzone' },
      'Drop a rigged humanoid model (.glb, .vrm or .fbx) here or anywhere on the page (Mixamo, Quaternius, VRoid, Unreal-style or 3ds Max Biped bone names), or ',
      h('button', { class: 'small', onclick: () => this.host.pickModelFile() }, 'choose a file'),
      '. Imported models are kept in this browser.');
    zone.addEventListener('dragenter', () => zone.classList.add('over'));
    zone.addEventListener('dragleave', () => zone.classList.remove('over'));
    zone.addEventListener('drop', () => zone.classList.remove('over'));
    sections.push(h('h4', {}, 'Custom figures'), zone);
    this.fill(this.lib, ...sections);
  }

  private card(item: LibraryItem, version: string, current: boolean): HTMLElement {
    const s = this.itemFigure(item);
    const img = s === null ? h('div', { class: 'thumb' }) : this.thumbImg(item, s, version);
    const entry = item.kind === 'model' ? this.host.catalog.get(item.model) : undefined;
    const el = h('div', {
      class: `pose-card fig-card${sameItem(item, this.chosen) ? ' selected' : ''}${current ? ' current' : ''}`,
      tabindex: 0,
      role: 'button',
      title: `${this.itemLabel(item)}: ${this.itemDescription(item)}${item.kind === 'scene' ? '\nDouble-click to load it' : ''}`,
    }, img, h('div', { class: 'pc-name' }, h('span', {}, this.itemLabel(item)),
      current ? h('span', { class: 'badge' }, 'loaded') : null,
      entry?.imported === true ? h('button', {
        class: 'small card-remove',
        title: `Remove ${entry.label} from this browser`,
        onclick: (e: Event) => {
          e.stopPropagation();
          this.host.removeModel(entry.id);
        },
      }, 'x') : null));
    el.addEventListener('click', () => this.choose(item));
    el.addEventListener('dblclick', () => {
      if (item.kind === 'scene') {
        this.host.selectFigure(item.id);
      }
    });
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        this.choose(item);
      }
    });
    el.addEventListener('mouseenter', () => {
      window.clearTimeout(this.hoverTimer);
      this.hoverTimer = window.setTimeout(() => {
        this.hover = item;
        this.drawStage();
      }, 90);
    });
    el.addEventListener('mouseleave', () => {
      window.clearTimeout(this.hoverTimer);
      if (this.hover !== null) {
        this.hover = null;
        this.drawStage();
      }
    });
    return el;
  }

  private choose(item: LibraryItem): void {
    this.chosen = sameItem(item, this.chosen) ? null : item;
    this.renderLibrary();
    this.renderActions();
    this.drawStage();
  }

  // ------------------------------------------------------------ thumbnails

  private thumbImg(item: LibraryItem, s: Subject, version: string): HTMLElement {
    const key = `${previewKey(s.fig, this.host.catalog)}|${item.kind === 'scene' ? this.poseKey(s, version) : 'stand'}`;
    const src = this.thumbs.get(key);
    const img = h('img', { class: 'thumb', alt: '', width: THUMB_W / 2, height: THUMB_H / 2, 'data-thumb': key, draggable: 'false' });
    if (src !== undefined) {
      img.src = src;
    } else {
      img.classList.add('loading');
      if (!this.thumbQueue.some((q) => q.key === key)) {
        this.thumbQueue.push({ key, item });
      }
      this.pumpThumbs();
    }
    return img;
  }

  /** Render queued thumbnails one at a time; each may need its figure built first. */
  private pumpThumbs(): void {
    if (this.thumbBusy) {
      return;
    }
    this.thumbBusy = true;
    const renderer = this.host.renderer;
    const step = async (): Promise<void> => {
      while (this.thumbQueue.length > 0) {
        const job = this.thumbQueue.shift();
        if (job === undefined) {
          break;
        }
        const s = this.itemFigure(job.item);
        let url = '';
        if (s !== null) {
          try {
            const key = await renderer.load(s.fig);
            renderer.activate(key);
            url = renderer.thumbnail(libraryFor(this.host.getDoc().poses), s.pose, job.key, THUMB_W, THUMB_H, s.edits);
          } catch {
            url = '';
          }
        }
        this.thumbs.set(job.key, url);
        for (const img of this.lib.querySelectorAll<HTMLImageElement>('img.thumb')) {
          if (img.dataset['thumb'] === job.key) {
            img.classList.remove('loading');
            if (url.length > 0) {
              img.src = url;
            }
          }
        }
        // let the page breathe between figures
        await new Promise((r) => window.setTimeout(r, 4));
      }
      this.thumbBusy = false;
    };
    void step();
  }

  // ------------------------------------------------------------ actions

  private renderActions(): void {
    const sel = this.host.selectedFigure();
    const c = this.chosen;
    const note = h('div', { class: 'fw-note muted' });
    /**
     * Run an action; a successful one changes the scene, which draws this
     * window again, so the choice is cleared first and put back on failure.
     */
    const act = (run: () => string[]): void => {
      const prev = this.chosen;
      this.chosen = null;
      const errs = run();
      if (errs.length > 0) {
        this.chosen = prev;
        note.textContent = errs.join('; ');
        note.classList.add('errors');
      }
    };
    const buttons: HTMLElement[] = [];
    if (c === null) {
      note.textContent = sel !== undefined
        ? `Choose a body type or model in the library to replace ${sel.id} or to add a figure, or another figure of the scene to load it.`
        : 'Choose an entry in the library: a figure of this scene to load it, or a body type or model to add a figure.';
    } else if (c.kind === 'scene') {
      const loaded = sel?.id === c.id;
      buttons.push(h('button', {
        class: 'primary',
        disabled: loaded,
        onclick: () => this.host.selectFigure(c.id),
      }, loaded ? `${c.id} is loaded` : `Load figure ${c.id}`));
      note.textContent = this.itemDescription(c);
    } else {
      const label = this.itemLabel(c);
      if (sel !== undefined) {
        buttons.push(h('button', {
          class: 'primary',
          title: `Give ${sel.id} the ${label} body and model, keeping its pose and place`,
          onclick: () => act(() => this.host.replaceFigure(sel.id, c)),
        }, `Replace figure ${sel.id}`));
      }
      buttons.push(h('button', {
        class: sel === undefined ? 'primary' : '',
        title: sel === undefined ? `Add a ${label} figure where the camera looks` : `Add a ${label} figure beside ${sel.id}`,
        onclick: () => act(() => this.host.addFigure(c)),
      }, 'Add as new figure'));
      note.textContent = `${label}: ${this.itemDescription(c)}`;
    }
    this.actions.replaceChildren(h('div', { class: 'row' }, ...buttons), note);
  }
}

function hashText(s: string): string {
  let hsh = 5381;
  for (let i = 0; i < s.length; i++) {
    hsh = ((hsh << 5) + hsh + s.charCodeAt(i)) | 0;
  }
  return (hsh >>> 0).toString(36);
}
