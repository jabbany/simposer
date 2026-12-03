// The pose builder (the Poses window, key L): a library of every pose recipe
// with rendered previews, a stage where a pose is built from a base pose and
// sub-poses laid onto it, and an inspector that shows how any recipe is made.
// See docs/interface.md and docs/pose-system.md.
//
// The pose being built is a remix (src/pose/lang/remix.ts): one pose
// expression such as `layer(walk(phase = 0.3, feet = tiptoe_feet), only(wave,
// arms))`. It can be applied to the selected figure, put on a quick key, or
// saved as a named pose in "my poses" (kept in the browser, available in
// every scene) or in the scene. Scene changes go through the DSL, so they can
// be undone.

import type { Figure, SceneDoc } from '../dsl/types.ts';
import { HAND_SHAPES } from '../dsl/vocab.ts';
import { formatDefinition, formatPoseExpr, parsePoseExpr, poseName, readDefineBlock } from '../pose/lang/ast.ts';
import type { PoseDef, PoseExpr, PoseParam } from '../pose/lang/ast.ts';
import { REGIONS, inRegion } from '../pose/lang/channels.ts';
import { COMBINATORS, JOINT_ATOMS, OTHER_ATOMS, evaluatePose } from '../pose/lang/evaluate.ts';
import type { PoseLibrary } from '../pose/lang/evaluate.ts';
import { explainPose, isAtomName, regionSummary, usedBy, valueKeys } from '../pose/lang/explain.ts';
import type { Recipe } from '../pose/lang/explain.ts';
import { defaultPoseDefs, defaultPoseSections, isWholeBodyPose, libraryFor, personalPoseDefs } from '../pose/lang/library.ts';
import { cloneRemix, decomposeRemix, emptyRemix, isPlainRemix, remixBaseExpr, remixExpr } from '../pose/lang/remix.ts';
import type { Remix } from '../pose/lang/remix.ts';
import { DEFAULT_VIEW } from '../render/poseRenderer.ts';
import type { PoseRenderer, PreviewView } from '../render/poseRenderer.ts';
import { posesText } from '../app/personalPoses.ts';
import { QUICK_KEY_COUNT, humanizePoseName } from '../app/quickPoses.ts';
import type { QuickPose, QuickPoses } from '../app/quickPoses.ts';
import { checkbox, h, selectField, slider } from './dom.ts';

/** Drag-and-drop data type for a pose (a QuickPose as JSON). */
export const POSE_DRAG_TYPE = 'application/x-simposer-pose';

export interface GalleryHost {
  readonly renderer: PoseRenderer;
  getDoc(): SceneDoc;
  selectedFigure(): Figure | undefined;
  /** pose the selected figure; returns error messages */
  poseSelected(pose: string): string[];
  /** apply a delta (define / undefine) to the scene; returns error messages */
  runDelta(delta: string, desc: string): string[];
  getQuickPoses(): QuickPoses;
  setQuickPose(index: number, qp: QuickPose | null): void;
  resetQuickPoses(): void;
  /** add or replace poses in my poses; returns error messages */
  savePersonal(defs: PoseDef[]): string[];
  /** remove a pose from my poses; returns error messages */
  removePersonal(name: string): string[];
  /** import `define pose` text into my poses; returns error messages */
  importPersonal(text: string): string[];
  download(text: string, fileName: string): void;
  /** draw this window again */
  rerender(): void;
  status(message: string, isError: boolean): void;
}

/** Make an element a drag source for a pose, given now or when the drag starts. */
export function setPoseDrag(el: HTMLElement, qp: QuickPose | (() => QuickPose | null)): void {
  el.draggable = true;
  el.addEventListener('dragstart', (e) => {
    const v = typeof qp === 'function' ? qp() : qp;
    if (e.dataTransfer === null || v === null) {
      e.preventDefault();
      return;
    }
    e.dataTransfer.setData(POSE_DRAG_TYPE, JSON.stringify(v));
    e.dataTransfer.setData('text/plain', v.pose);
    e.dataTransfer.effectAllowed = 'copy';
  });
}

/** Make an element accept a dropped pose. */
export function bindPoseDrop(el: HTMLElement, onDrop: (qp: QuickPose) => void): void {
  el.addEventListener('dragover', (e) => {
    if (e.dataTransfer !== null && e.dataTransfer.types.includes(POSE_DRAG_TYPE)) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      el.classList.add('drop-over');
    }
  });
  el.addEventListener('dragleave', () => el.classList.remove('drop-over'));
  el.addEventListener('drop', (e) => {
    el.classList.remove('drop-over');
    const raw = e.dataTransfer?.getData(POSE_DRAG_TYPE) ?? '';
    if (raw.length === 0) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    try {
      const v: unknown = JSON.parse(raw);
      if (typeof v === 'object' && v !== null) {
        const o = v as Record<string, unknown>;
        const label = o['label'];
        const pose = o['pose'];
        if (typeof label === 'string' && typeof pose === 'string') {
          onDrop({ label, pose });
        }
      }
    } catch {
      // not our data
    }
  });
}

interface Part {
  def: PoseDef;
  /** how the part is called on its own (`wave_arm(both)` for a one-arm part) */
  expr: PoseExpr;
  keys: string[];
}

/** What a render needs to know about the library, computed once per render. */
interface Catalog {
  lib: PoseLibrary;
  whole: PoseDef[];
  parts: Part[];
  /** changes whenever the user's or the scene's poses change */
  version: string;
}

type Category = 'all' | 'whole' | 'parts' | 'mine' | 'scene';

const SECTION_LABELS: Record<string, string> = {
  standing: 'Standing',
  moving: 'Moving',
  low: 'Low',
  'sitting and lying': 'Sitting and lying',
  recomposed: 'Built from other poses',
};

/** Regions tried, smallest first, to file a building block under. */
const PART_REGIONS = ['feet', 'legs', 'lower', 'hands', 'arms', 'head', 'torso', 'upper', 'body'];

/** Regions tried, smallest first, for where a part goes when laid onto a pose. */
const NATURAL_REGIONS = ['left_hand', 'right_hand', 'hands', 'left_foot', 'right_foot', 'feet', 'left_arm', 'right_arm', 'arms',
  'left_leg', 'right_leg', 'legs', 'pelvis', 'torso', 'head', 'body', 'lower', 'upper', 'all'];

/** Regions offered for taking from a whole pose. */
const TAKE_REGIONS = ['arms', 'left_arm', 'right_arm', 'hands', 'legs', 'feet', 'head', 'torso', 'upper', 'lower'];

const SIDES = ['left', 'right', 'both'];
const NAME_RE = /^[a-z_][a-z0-9_]*$/;
const THUMB_W = 176;
const THUMB_H = 208;

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function hashText(s: string): string {
  let hsh = 5381;
  for (let i = 0; i < s.length; i++) {
    hsh = ((hsh << 5) + hsh + s.charCodeAt(i)) | 0;
  }
  return (hsh >>> 0).toString(36);
}

function naturalRegion(keys: string[]): string {
  return NATURAL_REGIONS.find((r) => keys.length > 0 && keys.every((k) => inRegion(k, r))) ?? 'all';
}

function regionLabel(r: string): string {
  return r.replace(/_/g, ' ');
}

export class PoseGallery {
  private readonly host: GalleryHost;
  /** the pose being built */
  private build: Remix = emptyRemix('stand');
  /** an expression typed by hand, replacing what the controls describe */
  private customExpr: string | null = null;
  /** a temporary change shown on the stage while the pointer is over a card */
  private hover: { remix: Remix; label: string } | null = null;
  private hoverTimer = 0;
  /** recipes opened in the inspector, the last one shown */
  private trail: string[] = [];
  private filter = '';
  private category: Category = 'all';
  private view: PreviewView = { ...DEFAULT_VIEW };
  private editingKey: number | null = null;
  private editSource: string | null = null;
  private cat: Catalog | null = null;
  private renderedKey = '';

  // persistent elements: the stage canvas keeps its picture between renders
  private readonly root: HTMLElement;
  private readonly libCol: HTMLElement;
  private readonly stageCol: HTMLElement;
  private readonly inspCol: HTMLElement;
  private readonly stageWrap: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly stageLabel: HTMLElement;
  private readonly stageError: HTMLElement;
  private readonly controls: HTMLElement;
  private exprInput: HTMLInputElement | null = null;
  private buildErr: HTMLElement | null = null;

  // thumbnails, by library version and expression
  private readonly thumbs = new Map<string, string>();
  private thumbQueue: { key: string; expr: PoseExpr }[] = [];
  private thumbBusy = false;

  constructor(host: GalleryHost) {
    this.host = host;
    this.canvas = h('canvas', { class: 'stage-canvas', 'aria-label': 'Preview of the pose being built; drag to turn it, wheel to zoom' });
    this.stageLabel = h('div', { class: 'stage-label' });
    this.stageError = h('div', { class: 'stage-error' });
    this.stageWrap = h('div', { class: 'stage-wrap' }, this.canvas, this.stageLabel, this.stageError,
      h('div', { class: 'stage-hint' }, 'drag to turn, wheel to zoom, double-click to reset; drop a pose here to add it'));
    this.controls = h('div', { class: 'stage-controls' });
    this.libCol = h('div', { class: 'b-col b-lib' });
    this.stageCol = h('div', { class: 'b-col b-stage' }, this.stageWrap, this.controls);
    this.inspCol = h('div', { class: 'b-col b-insp' });
    this.root = h('div', { class: 'builder' }, this.libCol, this.stageCol, this.inspCol);
    this.bindStage();
  }

  // ------------------------------------------------------------ entry points

  /** Start building from the selected figure's pose (the Figure window's button). */
  loadFromFigure(): void {
    const fig = this.host.selectedFigure();
    if (fig === undefined) {
      return;
    }
    const lib = libraryFor(this.host.getDoc().poses);
    const r = decomposeRemix(lib, fig.pose);
    if (r !== null) {
      this.build = r;
      this.customExpr = null;
      this.trail = [r.base];
    } else {
      this.customExpr = formatPoseExpr(fig.pose);
    }
    this.renderedKey = '';
  }

  /** Open with a quick key in the editor. */
  editKey(index: number | null): void {
    this.editingKey = index;
    this.renderedKey = '';
  }

  // ------------------------------------------------------------ rendering

  /**
   * Draw the window into its body. Without `force`, nothing happens unless
   * the library, the selected figure or the quick keys changed.
   */
  render(body: HTMLElement, force: boolean): void {
    const doc = this.host.getDoc();
    const version = hashText([...personalPoseDefs(), ...doc.poses].map((d) => formatDefinition(d).join('\n')).join('\n'));
    const key = `${version}|${this.host.selectedFigure()?.id ?? ''}|${JSON.stringify(this.host.getQuickPoses())}`;
    if (!force && key === this.renderedKey && body.contains(this.root)) {
      return;
    }
    this.renderedKey = key;
    this.cat = this.catalog(version);
    if (!body.contains(this.root)) {
      body.replaceChildren(this.root);
    }
    this.renderLibrary();
    this.renderControls();
    this.renderInspector();
    this.drawStage();
  }

  private catalog(version: string): Catalog {
    const lib = libraryFor(this.host.getDoc().poses);
    const whole: PoseDef[] = [];
    const parts: Part[] = [];
    for (const d of lib.all()) {
      if (isWholeBodyPose(lib, d)) {
        whole.push(d);
        continue;
      }
      if (d.description.length === 0) {
        continue;
      }
      const required = d.params.filter((p) => p.def === null);
      if (required.some((p) => p.name !== 'side')) {
        continue;
      }
      const expr: PoseExpr = required.length === 0
        ? { k: 'word', w: d.name }
        : { k: 'call', name: d.name, args: [{ name: null, value: { k: 'word', w: 'both' } }] };
      try {
        parts.push({ def: d, expr, keys: valueKeys(evaluatePose(lib, expr)) });
      } catch {
        // a part that does not evaluate on its own is left out of the lists
      }
    }
    return { lib, whole, parts, version };
  }

  private get catalogNow(): Catalog {
    if (this.cat === null) {
      this.cat = this.catalog('');
    }
    return this.cat;
  }

  /** Replace a column's content, keeping its scroll position. */
  private fill(col: HTMLElement, ...nodes: (Node | null)[]): void {
    const scroll = col.scrollTop;
    col.replaceChildren(...nodes.filter((n): n is Node => n !== null));
    col.scrollTop = scroll;
  }

  // ------------------------------------------------------------ library column

  private renderLibrary(): void {
    const cat = this.catalogNow;
    const list = h('div', { class: 'pose-list' });
    const search = h('input', { type: 'search', class: 'pose-filter', placeholder: 'Filter by name or description', value: this.filter, 'aria-label': 'Filter poses' });
    search.addEventListener('input', () => {
      this.filter = search.value;
      list.replaceChildren(...this.sections(cat));
    });
    const cats: [Category, string][] = [['all', 'All'], ['whole', 'Whole'], ['parts', 'Parts'], ['mine', 'Mine'], ['scene', 'Scene']];
    const tabs = h('div', { class: 'cat-tabs', role: 'tablist' }, ...cats.map(([c, label]) => h('button', {
      class: `small${this.category === c ? ' active' : ''}`,
      role: 'tab',
      onclick: () => {
        this.category = c;
        this.renderLibrary();
      },
    }, label)));
    list.append(...this.sections(cat));
    this.fill(this.libCol,
      h('h3', {}, 'Quick keys'),
      this.quickKeyRow(),
      this.editingKey !== null ? this.quickKeyEditor(cat, this.editingKey) : null,
      h('h3', {}, 'Library'),
      search, tabs,
      h('p', { class: 'muted' }, 'Click a pose to see how it is built. Double-click, or drag it onto the stage, to use it: a whole pose becomes the base, a part is laid onto its region.'),
      list,
      this.importExport(cat));
  }

  private importExport(cat: Catalog): HTMLElement {
    const doc = this.host.getDoc();
    const pick = (): void => {
      const input = h('input', { type: 'file', accept: '.txt,text/plain' });
      input.addEventListener('change', () => {
        const f = input.files?.[0];
        if (f === undefined) {
          return;
        }
        void f.text().then((text) => {
          const errs = this.host.importPersonal(text);
          if (errs.length > 0) {
            this.host.status(errs.join('; '), true);
          }
        });
      });
      input.click();
    };
    return h('details', { class: 'import-export' },
      h('summary', {}, 'Import and export poses'),
      h('p', { class: 'muted' }, 'Pose files hold `define pose` blocks, as in the scene script. Imported poses join my poses; poses of the same name are replaced.'),
      h('div', { class: 'btns' },
        h('button', { class: 'small', onclick: pick }, 'Import into my poses'),
        h('button', { class: 'small', disabled: personalPoseDefs().length === 0, onclick: () => this.host.download(posesText(personalPoseDefs(), 'my poses'), 'my-poses.poses.txt') }, 'Export my poses'),
        h('button', { class: 'small', disabled: doc.poses.length === 0, onclick: () => this.host.download(posesText(doc.poses, `poses of the scene "${doc.title}"`), 'scene.poses.txt') }, 'Export scene poses'),
        h('button', { class: 'small', onclick: () => this.host.download(posesText(cat.lib.all(), 'every pose recipe'), 'all.poses.txt') }, 'Export all recipes')));
  }

  private matches(d: PoseDef): boolean {
    const f = this.filter.trim().toLowerCase();
    return f.length === 0 || d.name.includes(f.replace(/\s+/g, '_')) || d.description.toLowerCase().includes(f);
  }

  private sections(cat: Catalog): HTMLElement[] {
    const out: HTMLElement[] = [];
    const add = (title: string, defs: PoseDef[], empty = ''): void => {
      const shown = defs.filter((d) => this.matches(d));
      if (shown.length > 0) {
        out.push(h('section', { class: 'pose-section' }, h('h4', {}, title), h('div', { class: 'card-grid' }, ...shown.map((d) => this.card(cat, d)))));
      } else if (empty.length > 0 && this.filter.trim().length === 0) {
        out.push(h('section', { class: 'pose-section' }, h('h4', {}, title), h('p', { class: 'muted' }, empty)));
      }
    };
    const c = this.category;
    const isPart = (d: PoseDef): boolean => !isWholeBodyPose(cat.lib, d);
    const keep = (d: PoseDef): boolean => c === 'all' || c === 'mine' || c === 'scene' || (c === 'whole') !== isPart(d);
    if (c === 'all' || c === 'mine' || c === 'whole' || c === 'parts') {
      add('My poses', cat.lib.all().filter((d) => cat.lib.personalNames.has(d.name) && !cat.lib.userNames.has(d.name) && keep(d)),
        c === 'mine' ? 'Build a pose on the stage and save it to keep it here, in every scene.' : '');
    }
    if (c === 'all' || c === 'scene' || c === 'whole' || c === 'parts') {
      add('This scene', cat.lib.all().filter((d) => cat.lib.userNames.has(d.name) && keep(d)), c === 'scene' ? 'This scene defines no poses of its own.' : '');
    }
    if (c === 'mine' || c === 'scene') {
      return out;
    }
    const own = (d: PoseDef): boolean => cat.lib.userNames.has(d.name) || cat.lib.personalNames.has(d.name);
    if (c !== 'parts') {
      const sections = defaultPoseSections();
      const bySection = new Map<string, PoseDef[]>();
      for (const d of cat.whole) {
        if (own(d)) {
          continue;
        }
        const raw = sections.get(d.name) ?? 'other';
        // whole poses written among the building blocks (gait, under "legs") are strides
        const s = SECTION_LABELS[raw] !== undefined ? raw : 'moving';
        const list = bySection.get(s) ?? [];
        list.push(d);
        bySection.set(s, list);
      }
      for (const s of Object.keys(SECTION_LABELS)) {
        const defs = bySection.get(s);
        if (defs !== undefined) {
          add(SECTION_LABELS[s] ?? humanizePoseName(s), defs);
        }
      }
    }
    if (c !== 'whole') {
      const byRegion = new Map<string, PoseDef[]>();
      for (const part of cat.parts) {
        if (own(part.def)) {
          continue;
        }
        const region = PART_REGIONS.find((r) => part.keys.length > 0 && part.keys.every((k) => inRegion(k, r))) ?? 'all';
        const list = byRegion.get(region) ?? [];
        list.push(part.def);
        byRegion.set(region, list);
      }
      for (const r of PART_REGIONS.concat('all')) {
        const defs = byRegion.get(r);
        if (defs !== undefined) {
          add(`Parts: ${r}`, defs);
        }
      }
    }
    return out;
  }

  /** Quick keys whose pose is exactly this pose name. */
  private keysFor(name: string): number[] {
    const out: number[] = [];
    this.host.getQuickPoses().forEach((qp, i) => {
      if (qp !== null && qp.pose.trim() === name) {
        out.push(i + 1);
      }
    });
    return out;
  }

  private origin(cat: Catalog, name: string): 'scene' | 'mine' | 'library' {
    return cat.lib.userNames.has(name) ? 'scene' : cat.lib.personalNames.has(name) ? 'mine' : 'library';
  }

  private badges(cat: Catalog, d: PoseDef): (HTMLElement | null)[] {
    const builtIn = defaultPoseDefs().some((x) => x.name === d.name);
    const o = this.origin(cat, d.name);
    return [
      o === 'library' ? null : h('span', { class: `badge ${o}` }, builtIn ? `${o === 'scene' ? 'scene' : 'my'} edit` : o === 'scene' ? 'scene' : 'mine'),
      ...this.keysFor(d.name).map((k) => h('kbd', { title: `on quick key ${k}` }, String(k))),
    ];
  }

  /** How a library pose is drawn and laid onto the stage on its own. */
  private exprOf(cat: Catalog, d: PoseDef): PoseExpr {
    return cat.parts.find((p) => p.def.name === d.name)?.expr ?? { k: 'word', w: d.name };
  }

  private card(cat: Catalog, d: PoseDef): HTMLElement {
    const whole = isWholeBodyPose(cat.lib, d);
    const expr = this.exprOf(cat, d);
    const img = this.thumbImg(cat, expr);
    const selected = this.trail[this.trail.length - 1] === d.name;
    const el = h('div', {
      class: `pose-card${whole ? ' whole' : ' part'}${selected ? ' selected' : ''}`,
      tabindex: 0,
      role: 'button',
      title: `${d.name}${d.description.length > 0 ? `: ${d.description}` : ''}\nClick: show its recipe. Double-click or drag onto the stage: ${whole ? 'use as the base' : 'lay onto the pose'}. Drag onto a quick key: put it there.`,
    }, img, h('div', { class: 'pc-name' }, h('code', {}, d.name), ...this.badges(cat, d)));
    el.addEventListener('click', () => this.inspect(d.name, true));
    el.addEventListener('dblclick', () => this.useLibraryPose(d.name));
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.useLibraryPose(d.name);
      } else if (e.key === ' ') {
        e.preventDefault();
        this.inspect(d.name, true);
      }
    });
    el.addEventListener('mouseenter', () => {
      window.clearTimeout(this.hoverTimer);
      this.hoverTimer = window.setTimeout(() => {
        const r = this.withLibraryPose(cat, d.name);
        if (r !== null) {
          this.hover = r;
          this.drawStage();
        }
      }, 90);
    });
    el.addEventListener('mouseleave', () => {
      window.clearTimeout(this.hoverTimer);
      if (this.hover !== null) {
        this.hover = null;
        this.drawStage();
      }
    });
    setPoseDrag(el, { label: humanizePoseName(d.name), pose: formatPoseExpr(expr) });
    return el;
  }

  // ------------------------------------------------------------ thumbnails

  private thumbImg(cat: Catalog, expr: PoseExpr): HTMLElement {
    const key = `${cat.version}|${formatPoseExpr(expr)}`;
    const src = this.thumbs.get(key);
    const img = h('img', { class: 'thumb', alt: '', width: THUMB_W / 2, height: THUMB_H / 2, 'data-thumb': key, draggable: 'false' });
    if (src !== undefined) {
      img.src = src;
    } else {
      img.classList.add('loading');
      if (!this.thumbQueue.some((q) => q.key === key)) {
        this.thumbQueue.push({ key, expr });
      }
      this.pumpThumbs();
    }
    return img;
  }

  /** Render queued thumbnails a few at a time, between frames. */
  private pumpThumbs(): void {
    if (this.thumbBusy) {
      return;
    }
    this.thumbBusy = true;
    const renderer = this.host.renderer;
    void renderer.ready().then(() => {
      const step = (): void => {
        const start = performance.now();
        const cat = this.catalogNow;
        while (this.thumbQueue.length > 0 && performance.now() - start < 14) {
          const job = this.thumbQueue.shift();
          if (job === undefined || !job.key.startsWith(`${cat.version}|`)) {
            continue;
          }
          let url = '';
          try {
            url = renderer.thumbnail(cat.lib, job.expr, job.key, THUMB_W, THUMB_H);
          } catch {
            url = '';
          }
          this.thumbs.set(job.key, url);
          for (const img of this.root.querySelectorAll<HTMLImageElement>('img.thumb')) {
            if (img.dataset['thumb'] === job.key) {
              img.classList.remove('loading');
              if (url.length > 0) {
                img.src = url;
              } else {
                img.classList.add('broken');
              }
            }
          }
        }
        if (this.thumbQueue.length > 0) {
          // a timer, not an animation frame, so previews also fill in while the page is in the background
          window.setTimeout(step, 4);
        } else {
          this.thumbBusy = false;
          // thumbnails moved the shared mannequin; the stage poses it again when it draws next
        }
      };
      window.setTimeout(step, 0);
    }).catch((e: unknown) => {
      this.thumbBusy = false;
      this.host.status(`pose previews unavailable: ${errorText(e)}`, true);
    });
  }

  // ------------------------------------------------------------ quick keys

  private quickKeyRow(): HTMLElement {
    const qps = this.host.getQuickPoses();
    const row = h('div', { class: 'qk-row' });
    for (let i = 0; i < QUICK_KEY_COUNT; i++) {
      const qp = qps[i] ?? null;
      const tile = h('button', {
        class: `qk-tile${qp === null ? ' empty' : ''}${this.editingKey === i ? ' active' : ''}`,
        title: qp === null ? `Key ${i + 1} is empty: drop a pose here or click to choose one` : `${qp.label}: ${qp.pose}\nClick to edit; drag a pose here to replace it`,
        onclick: () => {
          this.editingKey = this.editingKey === i ? null : i;
          this.renderLibrary();
        },
      }, h('span', { class: 'k' }, String(i + 1)), qp?.label ?? 'empty');
      bindPoseDrop(tile, (dropped) => this.host.setQuickPose(i, dropped));
      row.append(tile);
    }
    return row;
  }

  private checkExpr(cat: Catalog, text: string): { expr: PoseExpr | null; error: string | null } {
    try {
      const expr = parsePoseExpr(text);
      evaluatePose(cat.lib, expr);
      return { expr, error: null };
    } catch (e) {
      return { expr: null, error: errorText(e) };
    }
  }

  private quickKeyEditor(cat: Catalog, i: number): HTMLElement {
    const qp = this.host.getQuickPoses()[i] ?? null;
    const label = h('input', { type: 'text', value: qp?.label ?? '', placeholder: 'shown on the key', 'aria-label': `Label of key ${i + 1}` });
    const pose = h('input', { type: 'text', class: 'mono', value: qp?.pose ?? '', placeholder: 'walk(phase = 0.3)', 'aria-label': `Pose of key ${i + 1}` });
    const err = h('div', { class: 'errors' });
    const close = (): void => {
      this.editingKey = null;
      this.renderLibrary();
    };
    const save = (): void => {
      const text = pose.value.trim();
      if (text.length === 0) {
        this.editingKey = null;
        this.host.setQuickPose(i, null);
        return;
      }
      const r = this.checkExpr(cat, text);
      if (r.expr === null) {
        err.textContent = r.error ?? 'not a pose';
        return;
      }
      const base = decomposeRemix(cat.lib, r.expr)?.base ?? poseName(r.expr);
      const lbl = label.value.trim();
      this.editingKey = null;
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
        h('button', {
          class: 'small',
          title: 'Fill in the pose being built on the stage',
          onclick: () => {
            pose.value = this.currentText(cat);
            if (label.value.trim().length === 0) {
              label.value = this.buildLabel();
            }
          },
        }, 'Use the stage pose'),
        qp !== null ? h('button', {
          class: 'small',
          title: 'Load this key\'s pose onto the stage',
          onclick: () => {
            const r = this.checkExpr(cat, qp.pose);
            if (r.expr !== null) {
              this.setBuildFromExpr(cat, r.expr);
            }
          },
        }, 'Load on stage') : null,
        h('button', {
          class: 'small',
          onclick: () => {
            this.editingKey = null;
            this.host.setQuickPose(i, null);
          },
        }, 'Clear'),
        h('button', { class: 'small', onclick: close }, 'Close')),
      h('div', { class: 'row' }, h('button', {
        class: 'small',
        onclick: () => {
          this.editingKey = null;
          this.host.resetQuickPoses();
        },
      }, 'Reset all keys to defaults')));
  }

  // ------------------------------------------------------------ building

  /** The build with a library pose used: a whole pose as the base, a part laid onto its region or into a slot. */
  private withLibraryPose(cat: Catalog, name: string): { remix: Remix; label: string } | null {
    const def = cat.lib.get(name);
    if (def === undefined) {
      return null;
    }
    const b = cloneRemix(this.build);
    if (isWholeBodyPose(cat.lib, def)) {
      b.base = def.name;
      b.args = new Map();
      return { remix: b, label: `${def.name} as the base` };
    }
    const part = cat.parts.find((p) => p.def.name === def.name);
    if (part === undefined) {
      return null;
    }
    const slot = cat.lib.get(b.base)?.params.find((p) => p.region !== null && part.keys.length > 0 && part.keys.every((k) => inRegion(k, p.region ?? '')));
    if (slot !== undefined) {
      b.args.set(slot.name, part.expr);
      return { remix: b, label: `${formatPoseExpr(part.expr)} in the ${slot.name} slot` };
    }
    const region = naturalRegion(part.keys);
    return { remix: this.withLayer(b, region, part.expr), label: `${formatPoseExpr(part.expr)} on the ${regionLabel(region)}` };
  }

  /** Lay a pose onto a region, replacing an earlier swap of the same region. */
  private withLayer(r: Remix, region: string, pose: PoseExpr): Remix {
    const b = cloneRemix(r);
    const existing = b.layers.find((l) => l.region === region);
    if (existing !== undefined) {
      existing.pose = pose;
    } else {
      b.layers.push({ region, pose });
    }
    return b;
  }

  private useLibraryPose(name: string): void {
    const r = this.withLibraryPose(this.catalogNow, name);
    if (r === null) {
      return;
    }
    this.setBuild(r.remix);
    this.host.status(`Stage: ${r.label}.`, false);
  }

  private setBuild(r: Remix): void {
    this.build = r;
    this.customExpr = null;
    this.hover = null;
    this.renderControls();
    this.drawStage();
    if (this.trail.length === 0) {
      this.renderInspector();
    }
  }

  private setBuildFromExpr(cat: Catalog, e: PoseExpr): void {
    const r = decomposeRemix(cat.lib, e);
    if (r !== null) {
      this.setBuild(r);
    } else {
      this.customExpr = formatPoseExpr(e);
      this.hover = null;
      this.renderControls();
      this.drawStage();
    }
  }

  private currentText(cat: Catalog): string {
    return this.customExpr ?? formatPoseExpr(remixExpr(cat.lib, this.build));
  }

  private buildLabel(): string {
    return humanizePoseName(this.build.base) + (this.customExpr === null && isPlainRemix(this.build) && this.build.args.size === 0 ? '' : '*');
  }

  /** A control changed the build: show the new expression and draw it. */
  private changed(): void {
    this.customExpr = null;
    if (this.exprInput !== null) {
      this.exprInput.value = this.currentText(this.catalogNow);
    }
    this.drawStage();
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
      this.paintStage();
    });
    const end = (): void => {
      drag = null;
    };
    this.canvas.addEventListener('pointerup', end);
    this.canvas.addEventListener('pointercancel', end);
    this.canvas.addEventListener('dblclick', () => {
      this.view = { ...DEFAULT_VIEW };
      this.paintStage();
    });
    this.canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.view.zoom = Math.max(0.5, Math.min(3, this.view.zoom * (e.deltaY > 0 ? 0.92 : 1.08)));
      this.paintStage();
    }, { passive: false });
    bindPoseDrop(this.stageWrap, (qp) => {
      const cat = this.catalogNow;
      const name = qp.pose.trim();
      if (NAME_RE.test(name) && cat.lib.get(name) !== undefined) {
        this.useLibraryPose(name);
        return;
      }
      const r = this.checkExpr(cat, qp.pose);
      if (r.expr === null) {
        this.host.status(r.error ?? 'not a pose', true);
        return;
      }
      // a part called with arguments (wave_arm(both)) is laid on; anything else becomes the build
      const def = r.expr.k === 'call' ? cat.lib.get(r.expr.name) : undefined;
      if (def !== undefined && !isWholeBodyPose(cat.lib, def)) {
        const keys = valueKeys(evaluatePose(cat.lib, r.expr));
        this.setBuild(this.withLayer(this.build, naturalRegion(keys), r.expr));
      } else {
        this.setBuildFromExpr(cat, r.expr);
      }
    });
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

  /** Pose the mannequin as the build (or the hover preview) and draw it. */
  private drawStage(): void {
    const cat = this.catalogNow;
    const renderer = this.host.renderer;
    const hover = this.hover;
    const text = hover !== null ? formatPoseExpr(remixExpr(cat.lib, hover.remix)) : this.currentText(cat);
    this.stageLabel.textContent = hover !== null ? `preview: ${hover.label}` : '';
    if (!renderer.isReady) {
      this.stageError.textContent = 'loading the figure...';
      void renderer.ready().then(() => this.drawStage()).catch((e: unknown) => {
        this.stageError.textContent = errorText(e);
      });
      return;
    }
    let msg = '';
    try {
      renderer.pose(cat.lib, parsePoseExpr(text), `${cat.version}|${text}`);
    } catch (e) {
      msg = errorText(e);
    }
    this.stageError.textContent = msg;
    if (hover === null && this.buildErr !== null) {
      this.buildErr.textContent = msg;
    }
    this.paintStage();
  }

  /** Draw the posed mannequin again from the current view. */
  private paintStage(): void {
    if (this.host.renderer.isReady && this.canvas.width > 0) {
      this.host.renderer.draw(this.canvas, this.view);
    }
  }

  // ------------------------------------------------------------ stage controls

  private renderControls(): void {
    const cat = this.catalogNow;
    const r = this.build;
    const def = cat.lib.get(r.base);
    const fig = this.host.selectedFigure();
    const parts: (Node | null)[] = [];

    parts.push(h('div', { class: 'row stage-tools' },
      h('button', { class: 'small', title: 'Start again from standing', onclick: () => this.setBuild(emptyRemix('stand')) }, 'New'),
      fig !== undefined ? h('button', {
        class: 'small',
        title: `Load ${fig.id}'s pose onto the stage`,
        onclick: () => {
          this.loadFromFigure();
          this.renderControls();
          this.renderInspector();
          this.drawStage();
        },
      }, `Load ${fig.id}'s pose`) : null));

    if (this.customExpr !== null) {
      parts.push(h('p', { class: 'muted' }, 'The pose below was typed by hand or is not in the shape the controls edit. Use New or a library pose to go back to the controls.'));
    } else {
      // base and its parameters
      parts.push(h('h4', {}, 'Base pose'));
      const opts = cat.whole.map((d) => ({ value: d.name, label: `${d.name.replace(/_/g, ' ')}${d.description.length > 0 ? ` - ${d.description}` : ''}` }));
      if (!opts.some((o) => o.value === r.base)) {
        opts.unshift({ value: r.base, label: r.base });
      }
      parts.push(selectField('base', opts, r.base, (v) => {
        r.base = v;
        r.args = new Map();
        this.changed();
        this.renderControls();
      }));
      for (const prm of def?.params ?? []) {
        parts.push(this.paramField(cat, r, prm));
      }
      parts.push(checkbox('Mirror: swap left and right', r.mirror, (v) => {
        r.mirror = v;
        this.changed();
      }));

      // sub-poses laid on
      parts.push(h('h4', {}, 'Laid on'));
      if (r.layers.length === 0) {
        parts.push(h('p', { class: 'muted' }, 'Nothing yet: double-click or drop a part, or use "Take" on a pose in the inspector.'));
      }
      r.layers.forEach((l, i) => {
        const regionSel = h('select', { 'aria-label': 'Region' });
        for (const name of Object.keys(REGIONS)) {
          regionSel.append(h('option', { value: name }, regionLabel(name)));
        }
        regionSel.value = l.region;
        regionSel.addEventListener('change', () => {
          l.region = regionSel.value;
          this.changed();
        });
        const poseSel = h('select', { 'aria-label': 'Pose the region comes from' });
        for (const o of this.poseOptions(cat, l.region, l.pose)) {
          poseSel.append(h('option', { value: o.value }, o.label));
        }
        poseSel.value = formatPoseExpr(l.pose);
        poseSel.addEventListener('change', () => {
          l.pose = this.parseOr(poseSel.value);
          this.changed();
        });
        parts.push(h('div', { class: 'swap-row' },
          regionSel, h('span', { class: 'muted' }, 'from'), poseSel,
          h('button', {
            class: 'small',
            title: 'Remove',
            onclick: () => {
              r.layers.splice(i, 1);
              this.changed();
              this.renderControls();
            },
          }, 'x')));
      });

      // blend
      parts.push(checkbox('Blend toward another pose', r.blend !== null, (v) => {
        const other = cat.whole.find((d) => d.name !== r.base && d.name === 'stand') ?? cat.whole.find((d) => d.name !== r.base);
        r.blend = v ? { pose: { k: 'word', w: other?.name ?? 'stand' }, t: 0.5 } : null;
        this.changed();
        this.renderControls();
      }));
      const b = r.blend;
      if (b !== null) {
        parts.push(selectField('toward', this.poseOptions(cat, null, b.pose), formatPoseExpr(b.pose), (v) => {
          b.pose = this.parseOr(v);
          this.changed();
        }));
        parts.push(slider({
          label: 'amount', min: -0.5, max: 1.5, step: 0.05, value: b.t,
          format: (v) => (v > 1 ? `${v} (more)` : String(v)),
          onInput: (v) => {
            b.t = round3(v);
            this.changed();
          },
        }));
      }
    }

    // result
    parts.push(h('h4', {}, 'Result'));
    const expr = h('input', { type: 'text', class: 'mono remix-expr', value: this.currentText(cat), spellcheck: 'false', 'aria-label': 'The pose as an expression' });
    expr.addEventListener('change', () => {
      const c = this.checkExpr(cat, expr.value.trim());
      if (c.expr === null) {
        if (this.buildErr !== null) {
          this.buildErr.textContent = c.error ?? 'not a pose';
        }
        return;
      }
      this.setBuildFromExpr(cat, c.expr);
    });
    this.exprInput = expr;
    const err = h('div', { class: 'errors' });
    this.buildErr = err;
    const chip = h('span', { class: 'drag-chip', title: 'Drag onto a quick key, here or on the action bar' }, 'drag to a key');
    setPoseDrag(chip, () => {
      const c = this.checkExpr(cat, this.currentText(cat));
      return c.expr === null ? null : { label: this.buildLabel(), pose: formatPoseExpr(c.expr) };
    });
    parts.push(expr, err);

    const keySel = h('select', { 'aria-label': 'Put on a quick key' });
    keySel.append(h('option', { value: '' }, 'Put on key...'));
    this.host.getQuickPoses().forEach((qp, i) => {
      keySel.append(h('option', { value: String(i) }, `${i + 1}: ${qp?.label ?? '(empty)'}`));
    });
    keySel.addEventListener('change', () => {
      const i = Number(keySel.value);
      if (keySel.value === '' || !Number.isInteger(i)) {
        return;
      }
      const c = this.checkExpr(cat, this.currentText(cat));
      if (c.expr === null) {
        err.textContent = c.error ?? 'not a pose';
        keySel.value = '';
        return;
      }
      this.host.setQuickPose(i, { label: this.buildLabel(), pose: formatPoseExpr(c.expr) });
    });
    parts.push(h('div', { class: 'row' },
      h('button', {
        class: 'primary small',
        disabled: fig === undefined,
        title: fig === undefined ? 'Select a figure first' : `Pose ${fig.id} like the stage`,
        onclick: () => {
          const errs = this.host.poseSelected(this.currentText(cat));
          err.textContent = errs.join('\n');
        },
      }, fig === undefined ? 'Apply to figure' : `Apply to ${fig.id}`),
      keySel, chip));

    // save
    parts.push(h('h4', {}, 'Save as a new pose'));
    const nameIn = h('input', { type: 'text', class: 'mono', placeholder: 'new_pose_name', 'aria-label': 'Name of the new pose' });
    const descIn = h('input', { type: 'text', placeholder: `built on ${r.base}`, 'aria-label': 'Description of the new pose' });
    const sceneOnly = h('input', { type: 'checkbox' });
    const save = (): void => this.saveBuild(cat, nameIn.value, descIn.value, sceneOnly.checked, err);
    nameIn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        save();
      }
    });
    parts.push(
      h('div', { class: 'field' }, h('label', {}, 'name'), nameIn),
      h('div', { class: 'field' }, h('label', {}, 'description'), descIn),
      h('div', { class: 'row' },
        h('button', { class: 'small primary', onclick: save }, 'Save'),
        h('label', { class: 'muted', style: 'display:flex;gap:5px;align-items:center' }, sceneOnly, 'only in this scene')),
      h('p', { class: 'muted' }, 'Saved poses go to my poses, kept in this browser and available in every scene; scenes that use them carry their definitions when exported.'));
    this.fill(this.controls, ...parts);
  }

  private saveBuild(cat: Catalog, rawName: string, rawDesc: string, sceneOnly: boolean, err: HTMLElement): void {
    const name = rawName.trim().toLowerCase();
    if (!NAME_RE.test(name)) {
      err.textContent = 'A pose name uses lowercase letters, digits and _, and starts with a letter.';
      return;
    }
    if (defaultPoseDefs().some((d) => d.name === name)) {
      err.textContent = `"${name}" is a library pose; choose another name, or use Edit recipe in the inspector to change it.`;
      return;
    }
    const desc = (rawDesc.trim().length > 0 ? rawDesc.trim() : `built on ${this.build.base}`).replace(/"/g, '\'');
    const text = this.definitionText(cat, name, desc);
    if (sceneOnly) {
      const errs = this.host.runDelta(text, `saved pose ${name}`);
      if (errs.length > 0) {
        err.textContent = errs.join('\n');
        return;
      }
    } else {
      let def: PoseDef;
      try {
        def = readDefineBlock([text], 0).def;
      } catch (e) {
        err.textContent = errorText(e);
        return;
      }
      const errs = this.host.savePersonal([def]);
      if (errs.length > 0) {
        err.textContent = errs.join('\n');
        return;
      }
    }
    this.host.status(`Saved ${name} ${sceneOnly ? 'in this scene' : 'to my poses'}. Drag its card onto a quick key to use it from the keyboard.`, false);
    this.build = emptyRemix(name);
    this.customExpr = null;
    this.trail = [name];
    this.category = 'all';
    this.renderedKey = '';
    this.host.rerender();
  }

  /**
   * `define pose` text for the build. When the base has a phase, the new
   * pose takes a phase too, so it keeps its stride slider.
   */
  private definitionText(cat: Catalog, name: string, desc: string): string {
    if (this.customExpr !== null) {
      return `define pose ${name} "${desc}" = ${this.customExpr}`;
    }
    const r = this.build;
    const phaseParam = cat.lib.get(r.base)?.params.find((x) => x.name === 'phase');
    const given = r.args.get('phase');
    const phaseValue = given !== undefined ? given : phaseParam?.def ?? null;
    if (phaseParam === undefined || phaseValue === null || phaseValue.k !== 'num') {
      return `define pose ${name} "${desc}" = ${formatPoseExpr(remixExpr(cat.lib, r))}`;
    }
    const lifted = cloneRemix(r);
    lifted.args.set('phase', { k: 'param', name: 'phase' });
    return `define pose ${name}(phase = ${formatPoseExpr(phaseValue)}) "${desc}" = ${formatPoseExpr(remixExpr(cat.lib, lifted))}`;
  }

  /** Options for a pose picker: whole poses, then parts that touch a region. */
  private poseOptions(cat: Catalog, region: string | null, current: PoseExpr | null): { value: string; label: string }[] {
    const opts = cat.whole.map((d) => ({ value: d.name, label: `${d.name.replace(/_/g, ' ')}${d.description.length > 0 ? ` - ${d.description}` : ''}` }));
    if (region !== null) {
      for (const part of cat.parts) {
        if (part.keys.some((k) => inRegion(k, region))) {
          const text = formatPoseExpr(part.expr);
          opts.push({ value: text, label: `part: ${text}${part.def.description.length > 0 ? ` - ${part.def.description}` : ''}` });
        }
      }
    }
    if (current !== null) {
      const text = formatPoseExpr(current);
      if (!opts.some((o) => o.value === text)) {
        opts.unshift({ value: text, label: text });
      }
    }
    return opts;
  }

  private parseOr(text: string): PoseExpr {
    try {
      return parsePoseExpr(text);
    } catch {
      return { k: 'word', w: text };
    }
  }

  private paramField(cat: Catalog, r: Remix, prm: PoseParam): HTMLElement {
    const cur = r.args.get(prm.name) ?? null;
    const set = (v: PoseExpr | null): void => {
      if (v === null) {
        r.args.delete(prm.name);
      } else {
        r.args.set(prm.name, v);
      }
      this.changed();
    };
    const label = prm.name.replace(/_/g, ' ');
    // slot: the parts that fit its region
    if (prm.region !== null) {
      const region = prm.region;
      const opts: { value: string; label: string }[] = [];
      if (prm.def !== null) {
        opts.push({ value: '', label: `default: ${formatPoseExpr(prm.def)}` });
      }
      for (const part of cat.parts) {
        if (part.keys.length > 0 && part.keys.every((k) => inRegion(k, region))) {
          const text = formatPoseExpr(part.expr);
          opts.push({ value: text, label: `${text}${part.def.description.length > 0 ? ` - ${part.def.description}` : ''}` });
        }
      }
      const curText = cur === null ? '' : formatPoseExpr(cur);
      if (!opts.some((o) => o.value === curText)) {
        opts.unshift({ value: curText, label: curText });
      }
      const f = selectField(`${label} (${regionLabel(region)})`, opts, curText, (v) => set(v === '' ? null : this.parseOr(v)));
      f.classList.toggle('overridden', cur !== null);
      return f;
    }
    // number with a numeric default: a slider
    const d = prm.def;
    if (d !== null && d.k === 'num' && (cur === null || cur.k === 'num')) {
      const dv = d.v;
      let lo = 0;
      let hi = 1;
      if (prm.name === 'phase') {
        hi = 0.99;
      } else if (dv > 1) {
        hi = dv * 2;
      } else if (dv < 0) {
        lo = dv * 2;
        hi = -dv * 2;
      }
      const step = hi - lo <= 2 ? 0.01 : (hi - lo) / 100 >= 1 ? 1 : 0.1;
      return slider({
        label, min: lo, max: hi, step, value: cur !== null && cur.k === 'num' ? cur.v : dv, highlight: cur !== null,
        onInput: (v) => set({ k: 'num', v: round3(v) }),
      });
    }
    // a word: a side or a hand shape from a list, anything else typed
    const word = cur !== null && cur.k === 'word' ? cur.w : d !== null && d.k === 'word' ? d.w : null;
    if (word !== null && (SIDES.includes(word) || (HAND_SHAPES as readonly string[]).includes(word))) {
      const list = SIDES.includes(word) ? SIDES : [...HAND_SHAPES];
      return selectField(label, list.map((x) => ({ value: x, label: x })), word, (v) => set({ k: 'word', w: v }));
    }
    const input = h('input', { type: 'text', class: 'mono', value: cur === null ? '' : formatPoseExpr(cur), placeholder: d === null ? 'required' : formatPoseExpr(d), 'aria-label': label });
    input.addEventListener('change', () => {
      const t = input.value.trim();
      if (t.length === 0) {
        set(null);
        return;
      }
      try {
        set(parsePoseExpr(t));
      } catch (e) {
        if (this.buildErr !== null) {
          this.buildErr.textContent = errorText(e);
        }
      }
    });
    return h('div', { class: `field${cur !== null ? ' overridden' : ''}` }, h('label', {}, label), input);
  }

  // ------------------------------------------------------------ inspector

  /** Show a recipe in the inspector; `fresh` starts a new path. */
  private inspect(name: string, fresh: boolean): void {
    if (fresh) {
      this.trail = [name];
    } else {
      const at = this.trail.indexOf(name);
      this.trail = at >= 0 ? this.trail.slice(0, at + 1) : [...this.trail, name];
    }
    this.editSource = null;
    this.inspCol.scrollTop = 0;
    this.renderInspector();
    for (const el of this.libCol.querySelectorAll<HTMLElement>('.pose-card')) {
      el.classList.toggle('selected', el.querySelector('code')?.textContent === name);
    }
  }

  private link(text: string, go: () => void, cls = 'pose-link'): HTMLElement {
    return h('a', {
      href: '#',
      class: cls,
      onclick: (e: Event) => {
        e.preventDefault();
        e.stopPropagation();
        go();
      },
    }, text);
  }

  /** A pose expression as text in which pose names link to their recipes. */
  private exprNodes(e: PoseExpr, lib: PoseLibrary, inAtom = false): (Node | string)[] {
    switch (e.k) {
      case 'word': {
        const r = inAtom ? undefined : lib.resolve(e.w);
        return [r === undefined ? e.w : this.link(e.w, () => this.inspect(r, false))];
      }
      case 'num':
      case 'param':
      case 'neg':
      case 'bin':
        return [formatPoseExpr(e)];
      case 'call': {
        const atom = isAtomName(e.name);
        const resolved = atom ? undefined : lib.resolve(e.name);
        let head: Node | string = e.name;
        if (atom) {
          head = h('span', { class: 'atom', title: `atom: ${JOINT_ATOMS[e.name]?.description ?? OTHER_ATOMS[e.name] ?? ''}` }, e.name);
        } else if (COMBINATORS[e.name] !== undefined) {
          head = h('span', { class: 'comb', title: COMBINATORS[e.name] ?? '' }, e.name);
        } else if (resolved !== undefined) {
          head = this.link(e.name, () => this.inspect(resolved, false));
        }
        const out: (Node | string)[] = [head, '('];
        e.args.forEach((a, i) => {
          if (i > 0) {
            out.push(', ');
          }
          if (a.name !== null) {
            out.push(`${a.name} = `);
          }
          out.push(...this.exprNodes(a.value, lib, atom || (e.name === 'only' && i === 1)));
        });
        out.push(')');
        return out;
      }
    }
  }

  private chips(keys: string[]): HTMLElement {
    return h('span', { class: 'chips' }, ...regionSummary(keys).map((r) => h('span', { class: 'chip' }, r)));
  }

  private renderInspector(): void {
    const cat = this.catalogNow;
    const name = this.trail[this.trail.length - 1] ?? this.build.base;
    const def = cat.lib.get(name);
    if (def === undefined) {
      this.trail = [];
      this.fill(this.inspCol, h('p', { class: 'muted' }, 'Click a pose in the library to see how it is built.'));
      return;
    }
    const nodes: (Node | null)[] = [];
    const crumbs = h('nav', { class: 'crumbs', 'aria-label': 'Recipe path' }, h('span', { class: 'muted' }, 'Recipe:'));
    const trail = this.trail.length > 0 ? this.trail : [name];
    trail.forEach((n, i) => {
      if (i > 0) {
        crumbs.append(h('span', { class: 'sep' }, '/'));
      }
      crumbs.append(i === trail.length - 1 ? h('b', {}, n) : this.link(n, () => this.inspect(n, false)));
    });
    nodes.push(crumbs);
    const whole = isWholeBodyPose(cat.lib, def);
    const expr = this.exprOf(cat, def);
    nodes.push(h('div', { class: 'recipe-head' }, h('code', { class: 'recipe-name' }, def.name), h('span', { class: 'badge' }, whole ? 'whole pose' : 'part'), ...this.badges(cat, def)));
    if (def.description.length > 0) {
      nodes.push(h('p', { class: 'recipe-desc' }, def.description));
    }

    // what can be done with it
    if (whole) {
      nodes.push(h('div', { class: 'btns' },
        h('button', { class: 'small primary', title: 'Make this the base of the pose on the stage, keeping what is laid on', onclick: () => this.useLibraryPose(def.name) }, 'Use as base'),
        this.host.selectedFigure() !== undefined ? h('button', {
          class: 'small',
          onclick: () => {
            const errs = this.host.poseSelected(def.name);
            if (errs.length > 0) {
              this.host.status(errs.join('; '), true);
            }
          },
        }, `Apply to ${this.host.selectedFigure()?.id ?? ''}`) : null));
      nodes.push(h('div', { class: 'take-row' }, h('span', { class: 'muted' }, 'Take its '), ...TAKE_REGIONS.map((rg) => {
        const b = h('button', { class: 'small', title: `Lay ${def.name}'s ${regionLabel(rg)} onto the stage pose` }, regionLabel(rg));
        b.addEventListener('click', () => {
          this.setBuild(this.withLayer(this.build, rg, { k: 'word', w: def.name }));
          this.host.status(`Stage: ${regionLabel(rg)} from ${def.name}.`, false);
        });
        b.addEventListener('mouseenter', () => {
          this.hover = { remix: this.withLayer(this.build, rg, { k: 'word', w: def.name }), label: `${regionLabel(rg)} from ${def.name}` };
          this.drawStage();
        });
        b.addEventListener('mouseleave', () => {
          this.hover = null;
          this.drawStage();
        });
        return b;
      })));
    } else {
      const part = cat.parts.find((x) => x.def.name === def.name);
      const action = part === undefined ? null : this.withLibraryPose(cat, def.name);
      nodes.push(h('p', { class: 'muted' }, part === undefined
        ? 'A building block that needs arguments; it is used inside other recipes.'
        : `A building block that sets the ${regionSummary(part.keys).join(', ')}.`));
      if (action !== null) {
        nodes.push(h('div', { class: 'btns' }, h('button', { class: 'small primary', onclick: () => this.useLibraryPose(def.name) }, `Lay on: ${action.label}`)));
      }
    }

    // how it is built, with this build's arguments when it is the base
    const args = (() => {
      if (def.name !== this.build.base || this.customExpr !== null) {
        return [];
      }
      const e = remixBaseExpr(cat.lib, this.build);
      return e.k === 'call' ? e.args : [];
    })();
    let recipe: Recipe | null = null;
    try {
      recipe = explainPose(cat.lib, def.name, args);
    } catch (e) {
      nodes.push(h('div', { class: 'errors' }, errorText(e)));
    }
    if (recipe !== null) {
      nodes.push(h('h4', {}, 'How it is built'), h('p', { class: 'muted' }, def.body !== null
        ? 'Each line sets its own part of the body; a later line marked override replaces what lines above it set. Click a name to open its recipe.'
        : 'A one-line recipe: another pose with arguments filled in, or a blend. Click a name to open its recipe.'));
      const list = h('div', { class: 'recipe-lines' });
      for (const line of recipe.lines) {
        list.append(h('div', { class: `recipe-line${line.error !== null ? ' bad' : ''}` },
          h('div', { class: 'rl-code' },
            line.override ? h('span', { class: 'tag' }, 'override') : null,
            line.slot !== null ? h('span', { class: 'tag slot' }, `slot ${line.slot}`) : null,
            ...this.exprNodes(line.expr, cat.lib)),
          this.chips(line.keys),
          line.error !== null ? h('div', { class: 'errors' }, line.error) : null));
      }
      nodes.push(list);
      const bound = recipe.bound;
      if (def.params.length > 0) {
        nodes.push(h('table', { class: 'params' }, h('tbody', {}, ...def.params.map((prm) => {
          const v = bound.get(prm.name);
          return h('tr', {},
            h('td', {}, h('code', {}, prm.name)),
            h('td', { class: 'muted' }, prm.region !== null ? `slot: ${regionLabel(prm.region)}` : prm.def === null ? 'required' : ''),
            h('td', {}, v === undefined ? '' : h('code', {}, ...this.exprNodes(v, cat.lib, prm.region === null))));
        }))));
      }
    }
    const users = usedBy(cat.lib, def.name);
    if (users.length > 0) {
      nodes.push(h('h4', {}, 'Used by'), h('div', { class: 'btns' }, ...users.map((n) => this.link(n, () => this.inspect(n, false), 'chip-link'))));
    }
    nodes.push(...this.sourceSection(cat, def, whole, expr));
    this.fill(this.inspCol, ...nodes);
  }

  private sourceSection(cat: Catalog, def: PoseDef, whole: boolean, expr: PoseExpr): Node[] {
    const text = formatDefinition(def).join('\n');
    const builtIn = defaultPoseDefs().some((x) => x.name === def.name);
    const o = this.origin(cat, def.name);
    const out: Node[] = [h('h4', {}, 'Recipe text')];
    if (this.editSource !== null) {
      const ta = h('textarea', { class: 'scene-text recipe-edit', spellcheck: 'false', 'aria-label': 'Recipe text' });
      ta.value = this.editSource;
      const err = h('div', { class: 'errors' });
      const nameOf = (src: string): string => (/define\s+pose\s+([a-z_][a-z0-9_]*)/i.exec(src)?.[1] ?? def.name).toLowerCase();
      const done = (name: string): void => {
        this.editSource = null;
        this.trail = [name];
        this.renderedKey = '';
        this.host.rerender();
      };
      const saveMine = (): void => {
        let parsed: PoseDef;
        try {
          parsed = readDefineBlock(ta.value.split(/\r?\n/), 0).def;
        } catch (e) {
          this.editSource = ta.value;
          err.textContent = errorText(e);
          return;
        }
        const errs = this.host.savePersonal([parsed]);
        if (errs.length > 0) {
          this.editSource = ta.value;
          err.textContent = errs.join('\n');
          return;
        }
        done(parsed.name);
      };
      const saveScene = (): void => {
        const errs = this.host.runDelta(ta.value, `edited pose ${nameOf(ta.value)}`);
        if (errs.length > 0) {
          this.editSource = ta.value;
          err.textContent = errs.join('\n');
          return;
        }
        done(nameOf(ta.value));
      };
      out.push(
        h('p', { class: 'muted' }, 'Save the changed recipe to my poses (every scene) or to this scene only; either replaces the library version there. Change the name to make a new pose.'),
        ta, err,
        h('div', { class: 'row' },
          h('button', { class: 'primary small', onclick: saveMine }, 'Save to my poses'),
          h('button', { class: 'small', onclick: saveScene }, 'Save to this scene'),
          h('button', {
            class: 'small',
            onclick: () => {
              this.editSource = null;
              this.renderInspector();
            },
          }, 'Cancel')));
      return out;
    }
    const det = h('details', { class: 'recipe-source' }, h('summary', {}, 'Show the recipe as text'), h('pre', { class: 'code' }, text));
    det.open = !whole;
    const manage: (HTMLElement | null)[] = [
      h('button', {
        class: 'small',
        onclick: () => {
          this.editSource = text;
          this.renderInspector();
        },
      }, 'Edit recipe'),
    ];
    if (o === 'scene') {
      manage.push(h('button', {
        class: 'small',
        title: 'Keep this pose in my poses, for every scene',
        onclick: () => {
          const errs = this.host.savePersonal([def]);
          if (errs.length > 0) {
            this.host.status(errs.join('; '), true);
            return;
          }
          // the scene's copy is no longer needed
          this.host.runDelta(`undefine pose ${def.name}`, `moved pose ${def.name} to my poses`);
          this.host.status(`${def.name} is now in my poses.`, false);
        },
      }, 'Move to my poses'));
      manage.push(h('button', {
        class: 'small',
        onclick: () => {
          const errs = this.host.runDelta(`undefine pose ${def.name}`, `${builtIn ? 'restored' : 'removed'} pose ${def.name}`);
          if (errs.length > 0) {
            this.host.status(errs.join('; '), true);
          }
        },
      }, builtIn || cat.lib.personalNames.has(def.name) ? 'Drop the scene version' : 'Remove from scene'));
    } else if (o === 'mine') {
      manage.push(h('button', {
        class: 'small',
        onclick: () => {
          const errs = this.host.removePersonal(def.name);
          if (errs.length > 0) {
            this.host.status(errs.join('; '), true);
          }
        },
      }, builtIn ? 'Remove my version' : 'Remove from my poses'));
    }
    manage.push(h('button', {
      class: 'small',
      title: 'Copy this pose as an expression, for the chat box or a script',
      onclick: () => {
        void navigator.clipboard?.writeText(formatPoseExpr(expr)).then(() => this.host.status(`Copied ${formatPoseExpr(expr)}`, false), () => this.host.status('Could not copy to the clipboard', true));
      },
    }, 'Copy'));
    out.push(det, h('div', { class: 'btns' }, ...manage));
    return out;
  }
}
