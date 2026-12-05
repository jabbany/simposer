// Application controller: owns the scene document, history and LLM settings,
// and connects the viewport with the game-style HUD (src/ui/hud.ts).

import { applyCommands } from '../dsl/apply.ts';
import type { ApplyContext } from '../dsl/apply.ts';
import { parseDelta } from '../dsl/commands.ts';
import { bodyParams, facingDeg, headingTo } from '../dsl/geometry.ts';
import { parseScene, personalPosesUsed, serializeScene } from '../dsl/sceneText.ts';
import { fmt, normDeg } from '../dsl/tokens.ts';
import { emptyScene } from '../dsl/types.ts';
import type { Figure, SceneDoc } from '../dsl/types.ts';
import {
  GROUND_KINDS, HAND_SHAPES, JOINTS, RENDER_STYLES,
} from '../dsl/vocab.ts';
import type { BodyParams } from '../dsl/vocab.ts';
import { LlmError, PROVIDER_DEFAULTS, makeProvider } from '../llm/providers.ts';
import type { ProviderKind, ProviderSettings } from '../llm/providers.ts';
import { translate, validateDelta } from '../llm/translate.ts';
import { formatDefinition, formatPoseExpr, poseArgNumber, poseName } from '../pose/lang/ast.ts';
import type { PoseDef, PoseExpr } from '../pose/lang/ast.ts';
import { referencedPoses } from '../pose/lang/explain.ts';
import { defaultPoseDefs, libraryFor, personalPoseDefs, wholeBodyPoses } from '../pose/lang/library.ts';
import { composePose } from '../pose/lang/compose.ts';
import type { ComposedPose } from '../pose/lang/compose.ts';
import { handShapeOf } from '../pose/lang/channels.ts';
import { decomposeRemix, isPlainRemix } from '../pose/lang/remix.ts';
import { MODEL_FILE_RE, creditText } from '../rig/catalog.ts';
import type { Catalog } from '../rig/catalog.ts';
import type { CameraPose } from '../render/cameraController.ts';
import { PoseRenderer } from '../render/poseRenderer.ts';
import { Viewport } from '../render/viewport.ts';
import { checkbox, h, selectField, slider } from '../ui/dom.ts';
import { Hud, WINDOW_IDS } from '../ui/hud.ts';
import type { HudHost, WindowId } from '../ui/hud.ts';
import { PoseGallery } from '../ui/poseGallery.ts';
import { QuickKeyEditor } from '../ui/quickKeys.ts';
import { libraryEmpty, libraryIO, librarySearch, librarySection, libraryTabs, matchesFilter, SectionState } from '../ui/library.ts';
import { FigureWindow } from '../ui/figureWindow.ts';
import type { LibraryItem } from '../ui/figureWindow.ts';
import { Vector2 } from 'three';
import { EXAMPLES } from './examples.ts';
import { SCENE_LIBRARY, SCENE_SECTIONS } from './sceneLibrary.ts';
import type { SceneCategory } from './sceneLibrary.ts';
import type { Example } from './examples.ts';
import { History } from './history.ts';
import type { EntrySource } from './history.ts';
import { addPersonalPoses, importPersonalPoses, loadPersonalPoses, personalUsers, removePersonalPose } from './personalPoses.ts';
import { defaultQuickPoses, loadQuickPoses, saveQuickPoses } from './quickPoses.ts';
import type { QuickPose, QuickPoses } from './quickPoses.ts';
import { lsGet, lsSet } from './storage.ts';

type HorizonMode = 'off' | 'interact' | 'always';

interface Settings {
  provider: ProviderSettings;
  showNames: boolean;
  showParts: boolean;
  showThirds: boolean;
  horizon: HorizonMode;
}

interface TransientEntry {
  request: string;
  text: string;
  state: 'pending' | 'failed';
  ts: number;
}

const LS_SCENE = 'simposer.scene';
const LS_SETTINGS = 'simposer.settings';
/** The tabs of the Settings window. */
type SettingsTab = 'general' | 'keys' | 'panels' | 'model' | 'credits';

/** The example scene shown on a first visit (no scene saved in the browser). */
const DEFAULT_EXAMPLE = 'Models and poses';

function loadSettings(): Settings {
  const base: Settings = { provider: { ...PROVIDER_DEFAULTS.none, apiKey: '' }, showNames: true, showParts: false, showThirds: true, horizon: 'interact' };
  const raw = lsGet(LS_SETTINGS);
  if (raw === null) {
    return base;
  }
  try {
    const s = JSON.parse(raw) as Partial<Settings>;
    return { ...base, ...s, provider: { ...base.provider, ...(s.provider ?? {}) } };
  } catch {
    return base;
  }
}

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (el === null) {
    throw new Error(`missing #${id}`);
  }
  return el;
}

export class App implements HudHost {
  readonly viewport: Viewport;
  private readonly hud: Hud;
  private doc: SceneDoc = emptyScene();
  private readonly history = new History();
  private readonly catalog: Catalog;
  private settings: Settings;
  private selected: string | null = null;
  private selectedPart: string | null = null;
  private transient: TransientEntry | null = null;
  private busy: AbortController | null = null;
  private sceneErrors: string[] = [];
  private saveTimer: number | null = null;
  private statusTimer: number | null = null;
  private grabKey: string | null = null;
  private grabCount = 0;
  private entryTimes = new Map<number, number>();
  private quickPoses: QuickPoses = loadQuickPoses();
  private readonly gallery: PoseGallery;
  private readonly figureWindow: FigureWindow;
  private readonly quickKeyEditor: QuickKeyEditor;
  /** the Settings window's open tab */
  private settingsTab: SettingsTab = 'general';
  /** the scene library's search, tab and collapsed sections */
  private sceneFilter = '';
  private sceneCategory: 'all' | SceneCategory = 'all';
  private readonly sceneSections = new SectionState('scenes');

  private readonly promptEl = $('prompt') as HTMLTextAreaElement;
  private readonly logEl = $('chat-log');
  private readonly statusEl = $('status');
  private readonly targetEl = $('target-frame');

  constructor(catalog: Catalog) {
    this.catalog = catalog;
    this.settings = loadSettings();
    let hudRef: Hud | null = null;
    this.viewport = new Viewport($('viewport'), catalog, {
      onPick: (r) => this.select(r?.figure ?? null, r?.part ?? null),
      onCameraCommit: (pose, rotated) => this.onCameraCommit(pose, rotated),
      onStatus: (m, err) => this.status(m, err),
      onFrame: (dt) => hudRef?.onFrame(dt),
    });
    this.viewport.setOverlay({ names: this.settings.showNames, parts: this.settings.showParts, thirds: this.settings.showThirds, horizon: this.settings.horizon });
    // my poses must be loaded before any scene that uses them is read
    const poseProblems = loadPersonalPoses();
    this.gallery = new PoseGallery({
      renderer: new PoseRenderer(catalog),
      getDoc: () => this.doc,
      selectedFigure: () => this.fig(this.selected ?? ''),
      poseSelected: (pose) => {
        if (this.selected === null) {
          return ['no figure is selected'];
        }
        return this.commit(`pose ${this.selected} ${pose}`, 'ui', `${this.selected}: ${pose}`, { skip: ['poses'] });
      },
      runDelta: (delta, desc) => this.commit(delta, 'ui', desc),
      getQuickPoses: () => this.getQuickPoses(),
      setQuickPose: (i, qp) => this.setQuickPose(i, qp),
      savePersonal: (defs) => this.savePersonal(defs),
      removePersonal: (name) => this.removePersonal(name),
      importPersonal: (text) => this.importPersonal(text),
      download: (text, name) => this.downloadText(text, name),
      rerender: () => this.renderWindow('poses', true),
      status: (m, err) => this.status(m, err),
    });
    this.quickKeyEditor = new QuickKeyEditor({
      getQuickPoses: () => this.getQuickPoses(),
      setQuickPose: (i, qp) => this.setQuickPose(i, qp),
      resetQuickPoses: () => this.resetQuickPoses(),
      library: () => libraryFor(this.doc.poses),
      openInPoses: (pose) => {
        const err = this.gallery.loadOnStage(pose);
        if (err !== null) {
          this.status(err, true);
          return;
        }
        this.hud.openWindow('poses');
      },
      rerender: () => this.renderWindow('settings', true),
    });
    this.figureWindow = new FigureWindow({
      catalog,
      renderer: new PoseRenderer(catalog),
      getDoc: () => this.doc,
      selectedFigure: () => this.fig(this.selected ?? ''),
      selectFigure: (id) => this.select(id, null),
      renderControls: (el) => this.renderFigureControls(el),
      replaceFigure: (id, item) => this.replaceFigure(id, item),
      addFigure: (item) => this.addLibraryFigure(item),
      pickModelFile: () => this.pickModelFile(),
      removeModel: (id) => {
        void this.catalog.removeImported(id).then(() => this.renderPanel());
      },
    });
    this.hud = new Hud(this);
    hudRef = this.hud;
    this.bindFileDrop();
    this.restore();
    if (poseProblems.length > 0) {
      this.status(`Some of my poses were left out: ${poseProblems.join('; ')}`, true);
    }
  }

  // ------------------------------------------------------------------ core

  get ctx(): ApplyContext {
    return {
      knownModels: this.catalog.ids,
      defaultModel: 'human',
      defaultBodies: this.catalog.defaultBodies(),
      crowdMix: [
        { model: 'human', body: 'adult_male' },
        { model: 'human', body: 'adult_female' },
        { model: 'human', body: 'heavy_male' },
        { model: 'human', body: 'heavy_female' },
        { model: 'human', body: 'elderly' },
        { model: 'human', body: 'athletic_male' },
        { model: 'human', body: 'athletic_female' },
        { model: 'human', body: 'teen_male' },
      ],
    };
  }

  private restore(): void {
    const saved = lsGet(LS_SCENE);
    if (saved !== null) {
      const r = parseScene(saved, this.ctx);
      if (r.doc !== null) {
        this.setDoc(r.doc);
        return;
      }
    }
    // with no saved scene, the app opens on the models-and-poses sampler
    const first = EXAMPLES.find((e) => e.label === DEFAULT_EXAMPLE) ?? EXAMPLES[0];
    if (first !== undefined) {
      this.runExample(first.delta, first.request, true);
    } else {
      this.setDoc(emptyScene());
    }
  }

  /** `skip`: windows not to draw again ('all' for none), e.g. the one whose slider made the change */
  private setDoc(doc: SceneDoc, opts: { skip?: WindowId[] | 'all' } = {}): void {
    this.doc = doc;
    if (this.selected !== null && !doc.figures.some((f) => f.id === this.selected)) {
      this.selected = null;
      this.selectedPart = null;
      this.viewport.select(null);
    }
    this.viewport.setDoc(doc);
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
    }
    this.saveTimer = window.setTimeout(() => lsSet(LS_SCENE, serializeScene(this.doc)), 400);
    this.renderLog();
    this.renderTarget();
    this.hud.refresh();
    if (opts.skip !== 'all') {
      this.renderWindows(opts.skip ?? [], false);
    }
    // a figure window that keeps its controls (its own slider is being
    // dragged) still shows the change in its preview
    if (this.hud.isOpen('figure') && (opts.skip === 'all' || (opts.skip ?? []).includes('figure'))) {
      this.figureWindow.update();
    }
  }

  /** Parse, validate and apply a delta. Returns error strings (empty on success). */
  commit(delta: string, source: EntrySource, request: string, opts: { coalesceKey?: string; attempts?: number; skip?: WindowId[] | 'all'; fresh?: boolean } = {}): string[] {
    const parsed = parseDelta(delta);
    if (parsed.errors.length > 0) {
      return parsed.errors.map((e) => `line ${e.line}: ${e.message}`);
    }
    const before = opts.fresh === true ? emptyScene() : this.doc;
    const res = applyCommands(before, parsed.commands, this.ctx);
    if (res.errors.length > 0) {
      return res.errors.map((e) => `line ${e.line}: ${e.message}`);
    }
    const entry = this.history.push({
      source, request, delta, before: this.doc, after: res.doc,
      coalesceKey: opts.coalesceKey ?? null, attempts: opts.attempts ?? 0,
    });
    this.entryTimes.set(entry.id, Date.now());
    if (res.touched.length === 1 && res.touched[0] !== undefined && source !== 'ui' && source !== 'camera') {
      this.selected = res.touched[0];
      this.selectedPart = null;
      this.viewport.select(this.selected);
    }
    this.setDoc(res.doc, { skip: opts.skip });
    return [];
  }

  private runExample(delta: string, request: string, fresh: boolean): boolean {
    const errs = this.commit(delta, 'example', request, { fresh });
    if (errs.length > 0) {
      this.status(`example failed: ${errs.join('; ')}`, true);
      return false;
    }
    return true;
  }

  /**
   * Run an example scene. A refinement of another example's scene first
   * builds that scene when the figure it refines is missing, as its own undo
   * step, so the refinement works from any scene.
   */
  private runExampleScene(ex: Example): void {
    const r = ex.refines;
    if (r !== undefined && !this.doc.figures.some((f) => f.id === r.figure)) {
      const base = SCENE_LIBRARY.find((e) => e.label === r.example);
      if (base === undefined || !this.runExample(base.delta, base.request, base.fresh)) {
        return;
      }
      this.status(`Built "${base.label}" first, the scene this example refines.`, false);
    }
    this.runExample(ex.delta, ex.request, ex.fresh);
  }

  undo(): void {
    const d = this.history.undo();
    if (d !== null) {
      this.setDoc(d);
    }
  }

  redo(): void {
    const d = this.history.redo();
    if (d !== null) {
      this.setDoc(d);
    }
  }

  status(msg: string, isError: boolean): void {
    this.statusEl.textContent = msg;
    this.statusEl.classList.toggle('error', isError);
    if (this.statusTimer !== null) {
      window.clearTimeout(this.statusTimer);
    }
    if (msg.length > 0) {
      this.statusTimer = window.setTimeout(() => {
        this.statusEl.textContent = '';
      }, isError ? 7000 : 3500);
    }
  }

  // ------------------------------------------------------------------ HUD host

  getDoc(): SceneDoc {
    return this.doc;
  }

  getSelection(): { figure: string | null; part: string | null } {
    return { figure: this.selected, part: this.selectedPart };
  }

  select(fig: string | null, part: string | null): void {
    const changed = fig !== this.selected;
    this.selected = fig;
    this.selectedPart = part;
    this.viewport.select(fig);
    this.renderTarget();
    this.hud.refresh();
    if (changed) {
      this.renderPanel();
    }
  }

  private uiCommit(delta: string, desc: string, coalesceKey?: string): void {
    const errs = this.commit(delta, 'ui', desc, { coalesceKey });
    if (errs.length > 0) {
      this.status(errs.join('; '), true);
    }
  }

  applyPose(pose: string): void {
    if (this.selected === null) {
      return;
    }
    this.uiCommit(`pose ${this.selected} ${pose}`, `${this.selected}: ${pose.replace(/_/g, ' ')}`);
  }

  getQuickPoses(): QuickPoses {
    return this.quickPoses;
  }

  setQuickPose(index: number, qp: QuickPose | null): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.quickPoses.length) {
      return;
    }
    this.quickPoses = this.quickPoses.map((q, i) => (i === index ? qp : q));
    saveQuickPoses(this.quickPoses);
    this.hud.refresh();
    this.renderPanel();
    if (qp !== null) {
      this.status(`Key ${index + 1} now poses "${qp.label}".`, false);
    }
  }

  resetQuickPoses(): void {
    this.quickPoses = defaultQuickPoses();
    saveQuickPoses(this.quickPoses);
    this.hud.refresh();
    this.renderPanel();
  }

  /** Open the Settings window on the quick keys, editing one of them if given. */
  openQuickKeys(editKey: number | null): void {
    this.quickKeyEditor.editing = editKey;
    this.settingsTab = 'keys';
    if (this.hud.isOpen('settings')) {
      this.renderWindow('settings', true);
    }
    this.hud.openWindow('settings');
    this.hud.windowBody('settings')?.querySelector('.qk-settings')?.scrollIntoView({ block: 'nearest' });
  }

  // ------------------------------------------------------------------ my poses

  /** After my poses change: figures using them re-pose, and the scene text carries the new versions. */
  private personalChanged(): void {
    this.viewport.setDoc(this.doc);
    lsSet(LS_SCENE, serializeScene(this.doc));
    this.hud.refresh();
    this.renderPanel();
  }

  /**
   * Add poses to my poses. Scene poses they are built on come along, since
   * my poses must work in every scene.
   */
  private savePersonal(defs: PoseDef[]): string[] {
    const lib = libraryFor(this.doc.poses);
    const names = new Set(defs.map((d) => d.name));
    const extra: PoseDef[] = [];
    const visit = (d: PoseDef): void => {
      for (const n of referencedPoses(lib, d)) {
        const sd = lib.get(n);
        if (sd !== undefined && lib.userNames.has(n) && !names.has(n)) {
          names.add(n);
          visit(sd);
          extra.push(sd);
        }
      }
    };
    defs.forEach(visit);
    const errs = addPersonalPoses([...extra, ...defs]);
    if (errs.length > 0) {
      return errs;
    }
    if (extra.length > 0) {
      this.status(`Also added ${extra.map((d) => d.name).join(', ')} from this scene to my poses, since the new pose uses them.`, false);
    }
    this.personalChanged();
    return [];
  }

  /** Remove a pose from my poses; a scene that uses it keeps a copy of its own. */
  private removePersonal(name: string): string[] {
    const def = personalPoseDefs().find((d) => d.name === name);
    if (def === undefined) {
      return [`${name} is not in my poses`];
    }
    // refuse before changing the scene, so a refused removal changes nothing
    const users = personalUsers(name);
    if (users.length > 0) {
      return [`${name} is used by ${users.join(', ')} in my poses; remove those first`];
    }
    const builtIn = defaultPoseDefs().some((d) => d.name === name);
    if (!builtIn && personalPosesUsed(this.doc).some((d) => d.name === name)) {
      const errs = this.commit(formatDefinition(def).join('\n'), 'ui', `kept pose ${name} in this scene`);
      if (errs.length > 0) {
        return errs;
      }
      this.status(`${name} was removed from my poses; this scene uses it, so it keeps its own copy.`, false);
    }
    const err = removePersonalPose(name);
    if (err !== null) {
      return [err];
    }
    this.personalChanged();
    return [];
  }

  private importPersonal(text: string): string[] {
    const r = importPersonalPoses(text);
    const parts: string[] = [];
    if (r.added.length > 0) {
      parts.push(`added ${r.added.join(', ')}`);
    }
    if (r.replaced.length > 0) {
      parts.push(`replaced ${r.replaced.join(', ')}`);
    }
    if (parts.length > 0) {
      this.personalChanged();
      this.status(`My poses: ${parts.join('; ')}.${r.errors.length > 0 ? ` Left out: ${r.errors.join('; ')}` : ''}`, r.errors.length > 0);
      return [];
    }
    return r.errors.length > 0 ? r.errors : ['the file has no pose definitions'];
  }

  addFigureAt(x: number, z: number): void {
    const errs = this.addFigure(x, z, null);
    if (errs.length > 0) {
      this.status(errs.join('; '), true);
    }
  }

  /**
   * Add a figure at a point, facing the camera. `look` gives its model and
   * body; without it, the human figure alternates between a woman and a man.
   */
  private addFigure(x: number, z: number, look: { model: string; body: string } | null): string[] {
    let n = 1;
    while (this.doc.figures.some((f) => f.id === `person_${n}`) || this.doc.props.some((p) => p.id === `person_${n}`)) {
      n++;
    }
    const id = `person_${n}`;
    const cam = this.viewport.controller.pose;
    const facing = Math.round(headingTo(x, z, cam.x, cam.z));
    const model = look?.model ?? 'human';
    const body = look?.body ?? (n % 2 === 0 ? 'adult_male' : 'adult_female');
    const errs = this.commit(`add ${id} model ${model} body ${body} at ${fmt(round(x, 2))} ${fmt(round(z, 2))} facing ${facing}`, 'ui', `added ${id}`);
    if (errs.length === 0) {
      this.select(id, null);
      this.status(`Added ${id}. Press 1-9 to pose it, G to move it, Enter to describe it.`, false);
    }
    return errs;
  }

  /** Model and body type of a figure library entry (not a scene figure). */
  private libraryLook(item: LibraryItem): { model: string; body: string } | null {
    if (item.kind === 'body') {
      return { model: 'human', body: item.body };
    }
    if (item.kind === 'model') {
      const e = this.catalog.get(item.model);
      return e === undefined ? null : { model: e.id, body: e.defaultBody };
    }
    return null;
  }

  /**
   * Give a figure a library entry's model and body type, keeping its pose,
   * place and edits. A rigged model keeps the figure's body (it follows only
   * the height); a body type of the human figure replaces the body and its
   * adjustments.
   */
  private replaceFigure(id: string, item: LibraryItem): string[] {
    const f = this.fig(id);
    const look = this.libraryLook(item);
    if (f === undefined || look === null) {
      return ['choose a body type or model to replace the figure with'];
    }
    const lines: string[] = [];
    if (f.model !== look.model) {
      lines.push(`model ${id} ${look.model}`);
    }
    if (item.kind === 'body') {
      lines.push(`body ${id} ${look.body}`);
    }
    if (lines.length === 0) {
      return [`${id} already is that`];
    }
    const errs = this.commit(lines.join('\n'), 'ui', `${id}: ${item.kind === 'body' ? look.body.replace(/_/g, ' ') : look.model}`);
    if (errs.length === 0) {
      this.status(`${id} is now ${item.kind === 'body' ? `a ${look.body.replace(/_/g, ' ')}` : this.catalog.get(look.model)?.label ?? look.model}. Ctrl+Z to undo.`, false);
    }
    return errs;
  }

  /** Add a library entry as a new figure: beside the selected figure, or where the camera looks. */
  private addLibraryFigure(item: LibraryItem): string[] {
    const look = this.libraryLook(item);
    if (look === null) {
      return ['choose a body type or model to add'];
    }
    const sel = this.fig(this.selected ?? '');
    let x: number;
    let z: number;
    if (sel !== undefined) {
      // a step to the selected figure's right
      const a = facingDeg(this.doc, sel) * Math.PI / 180;
      x = sel.x - Math.cos(a) * 0.9;
      z = sel.z + Math.sin(a) * 0.9;
    } else {
      const cam = this.viewport.controller.pose;
      const hit = this.viewport.groundAt(new Vector2(0, 0), 30);
      x = hit?.x ?? cam.x + Math.sin(cam.yaw * Math.PI / 180) * 3;
      z = hit?.z ?? cam.z + Math.cos(cam.yaw * Math.PI / 180) * 3;
    }
    return this.addFigure(x, z, look);
  }

  grabMove(x: number, z: number): void {
    if (this.selected === null) {
      return;
    }
    if (this.grabKey === null) {
      this.history.seal();
      this.grabKey = `grab:${++this.grabCount}`;
    }
    const f = this.doc.figures.find((q) => q.id === this.selected);
    if (f !== undefined && Math.hypot(f.x - x, f.z - z) < 0.01) {
      return;
    }
    this.commit(`place ${this.selected} at ${fmt(round(x, 2))} ${fmt(round(z, 2))}`, 'ui', `moved ${this.selected}`, { coalesceKey: this.grabKey, skip: 'all' });
  }

  grabRotate(deg: number): void {
    const f = this.doc.figures.find((q) => q.id === this.selected);
    if (f === undefined) {
      return;
    }
    if (this.grabKey === null) {
      this.history.seal();
      this.grabKey = `grab:${++this.grabCount}`;
    }
    this.commit(`face ${f.id} ${fmt(Math.round(normDeg(facingDeg(this.doc, f) + deg)))}`, 'ui', `moved ${f.id}`, { coalesceKey: this.grabKey, skip: 'all' });
  }

  grabEnd(cancel: boolean): void {
    if (cancel && this.grabKey !== null) {
      const top = this.history.entries[this.history.entries.length - 1];
      if (top !== undefined && top.coalesceKey === this.grabKey) {
        this.undo();
      }
    }
    this.grabKey = null;
    this.history.seal();
    this.renderPanel();
  }

  deleteSelected(): void {
    if (this.selected === null) {
      return;
    }
    const id = this.selected;
    this.uiCommit(`remove ${id}`, `removed ${id}`);
    this.status(`Removed ${id}. Ctrl+Z to undo.`, false);
  }

  frameSelected(): void {
    const f = this.doc.figures.find((q) => q.id === this.selected);
    if (f === undefined) {
      return;
    }
    const cam = this.viewport.controller.pose;
    const az = Math.round(normDeg(headingTo(f.x, f.z, cam.x, cam.z) - facingDeg(this.doc, f)));
    this.uiCommit(`camera orbit ${f.id} azimuth ${az} elevation 5`, `framed ${f.id}`);
  }

  async snapshot(): Promise<void> {
    await this.saveImage();
  }

  onModeChange(interacting: boolean): void {
    // no selection tint while looking: it would change the reference shading
    this.viewport.setSelectionTint(interacting);
  }

  // ------------------------------------------------------------------ chat

  async send(): Promise<void> {
    const text = this.promptEl.value.trim();
    if (text.length === 0 || this.busy !== null) {
      return;
    }
    this.promptEl.value = '';
    this.promptEl.style.height = '';
    // 1. Direct DSL: if every line parses and applies, no LLM is needed.
    const parsed = parseDelta(text);
    if (parsed.errors.length === 0 && parsed.commands.length > 0) {
      const errs = validateDelta(this.doc, text, this.ctx);
      if (errs.length === 0) {
        this.commit(text, 'dsl', text);
        return;
      }
      if (makeProvider(this.settings.provider) === null) {
        this.showFailure(text, errs.join('\n'));
        return;
      }
    }
    // 2. Natural language via the configured provider.
    const provider = makeProvider(this.settings.provider);
    if (provider === null) {
      this.showFailure(text, 'To use plain-language requests, choose a language model in Settings (press O).\nYou can also type commands directly, e.g. "pose runner wave".');
      return;
    }
    this.busy = new AbortController();
    this.transient = { request: text, text: `asking ${this.settings.provider.model}...`, state: 'pending', ts: Date.now() };
    this.renderLog();
    try {
      const history = this.history.entries.filter((e) => e.source === 'nl').map((e) => ({ request: e.request, delta: e.delta }));
      const res = await translate(text, this.doc, {
        provider,
        models: this.catalog.entries.map((e) => ({ id: e.id, description: e.description })),
        ctx: this.ctx,
        history,
        signal: this.busy.signal,
        onAttempt: (n) => {
          if (this.transient !== null && n > 1) {
            this.transient.text = `repairing (attempt ${n})...`;
            this.renderLog();
          }
        },
      });
      this.transient = null;
      const errs = this.commit(res.delta, 'nl', text, { attempts: res.attempts });
      if (errs.length > 0) {
        this.showFailure(text, errs.join('\n'));
      }
    } catch (e) {
      const msg = e instanceof LlmError || e instanceof Error ? e.message : String(e);
      this.showFailure(text, msg);
    } finally {
      this.busy = null;
    }
  }

  private showFailure(request: string, text: string): void {
    this.transient = { request, text, state: 'failed', ts: Date.now() };
    this.renderLog();
  }

  // ------------------------------------------------------------------ camera

  private onCameraCommit(pose: CameraPose, rotated: boolean): void {
    const c = this.doc.camera;
    const lines = [`camera position ${fmt(round(pose.x, 2))} ${fmt(round(pose.y, 2))} ${fmt(round(pose.z, 2))}`];
    if (rotated || c.aim.kind === 'angles') {
      lines.push(`camera angles ${fmt(round(normDeg(pose.yaw), 1))} ${fmt(round(pose.pitch, 1))}`);
    }
    if (Math.abs(pose.lens - c.lens) > 0.05) {
      lines.push(`camera lens ${fmt(round(pose.lens, 1))}mm`);
    }
    this.commit(lines.join('\n'), 'camera', 'moved the camera', { coalesceKey: 'camera-walk', skip: ['figure', 'poses', 'settings'] });
  }

  // ------------------------------------------------------------------ rendering

  private renderTarget(): void {
    const el = this.targetEl;
    el.replaceChildren();
    const f = this.doc.figures.find((q) => q.id === this.selected);
    if (f === undefined) {
      el.append(
        h('div', { class: 'name', style: 'color: var(--muted); font-size: 15px' }, 'No figure selected'),
        h('div', { class: 'sub' }, 'Aim at a figure and click, press Tab to cycle, or N to add one.'),
        h('div', { class: 'sub' }, `${this.doc.figures.length} figure${this.doc.figures.length === 1 ? '' : 's'} in "${this.doc.title}"`),
      );
      return;
    }
    const bp = bodyParams(f);
    const model = this.catalog.get(f.model)?.label ?? f.model;
    const lib = libraryFor(this.doc.poses);
    const poseDef = lib.get(poseName(f.pose));
    const phase = poseArgNumber(f.pose, 'phase');
    // a pose with arguments other than the phase is shown as written
    const customized = f.pose.k === 'call' && f.pose.args.some((a) => a.name !== 'phase');
    const remix = poseDef === undefined ? decomposeRemix(lib, f.pose) : null;
    const baseText = poseDef !== undefined && poseDef.description.length > 0
      ? poseDef.description
      : remix !== null && !isPlainRemix(remix) ? `remix of ${remix.base.replace(/_/g, ' ')}` : poseName(f.pose).replace(/_/g, ' ');
    const poseText = `${baseText}${phase !== undefined ? ` (phase ${phase})` : ''}`;
    const extras: string[] = [];
    const nJoints = Object.keys(f.joints).length;
    if (nJoints > 0) {
      extras.push(`${nJoints} joint adjustment${nJoints === 1 ? '' : 's'}`);
    }
    for (const [eff, t] of Object.entries(f.reaches)) {
      if (t !== undefined) {
        const target = t.kind === 'part' ? `${t.figure === f.id ? 'own' : t.figure} ${t.part.replace(/_/g, ' ')}` : t.kind;
        extras.push(`${eff.replace(/_/g, ' ')} on ${target}`);
      }
    }
    if (f.look !== null) {
      extras.push(`looking at ${f.look.kind === 'part' ? `${f.look.figure}'s ${f.look.part.replace(/_/g, ' ')}` : f.look.kind === 'figure' ? f.look.figure : f.look.kind}`);
    }
    const dot = ` ${String.fromCharCode(183)} `; // middle dot
    const children: (HTMLElement | null)[] = [
      h('div', { class: 'name' }, f.id),
      h('div', { class: 'sub' }, `${model}${dot}${f.body.replace(/_/g, ' ')}${dot}${bp.height.toFixed(2)} m`),
      h('div', { class: 'sub' }, `Pose: ${poseText}`),
      customized ? h('div', { class: 'sub' }, h('code', {}, formatPoseExpr(f.pose))) : null,
      extras.length > 0 ? h('div', { class: 'sub' }, extras.join(', ')) : null,
      this.selectedPart !== null ? h('div', { class: 'sub' }, 'Part: ', h('b', {}, this.selectedPart.replace(/_/g, ' ')), h('button', {
        class: 'small', style: 'margin-left:6px', title: 'Insert into the chat box',
        onclick: () => this.insertIntoPrompt(`${f.id}.${this.selectedPart ?? ''}`),
      }, 'use in chat')) : null,
      h('div', { class: 'row' },
        h('button', { class: 'small', onclick: () => this.hud.openWindow('figure') }, 'Edit ', h('kbd', {}, 'C')),
        h('button', { class: 'small', onclick: () => this.frameSelected() }, 'Frame ', h('kbd', {}, 'F')),
        h('button', { class: 'small', onclick: () => this.deleteSelected() }, 'Remove ', h('kbd', {}, 'Del')),
      ),
    ];
    el.append(...children.filter((c): c is HTMLElement => c !== null));
  }

  private insertIntoPrompt(text: string): void {
    const ta = this.promptEl;
    const pad = ta.value.length > 0 && !/\s$/.test(ta.value) ? ' ' : '';
    ta.value = `${ta.value}${pad}${text} `;
    this.hud.openChat();
  }

  private renderLog(): void {
    ($('undo') as HTMLButtonElement).disabled = !this.history.canUndo;
    ($('redo') as HTMLButtonElement).disabled = !this.history.canRedo;
    const p = this.settings.provider;
    $('provider-label').textContent = p.kind === 'none' ? 'commands only (no language model)' : `${p.kind}: ${p.model}`;
    const el = this.logEl;
    el.replaceChildren();
    const who: Record<EntrySource, string> = { nl: 'You', dsl: 'You (commands)', ui: 'Edit', camera: 'Camera', scene: 'Scene', example: 'Example' };
    for (const e of this.history.entries.slice(-30)) {
      const meta = e.attempts > 1 ? `${e.attempts} attempts` : '';
      el.append(h('div', { class: 'entry', 'data-ts': this.entryTimes.get(e.id) ?? 0 },
        h('div', { class: 'req' }, h('span', { class: 'who' }, `${who[e.source]}:`), e.request),
        meta.length > 0 ? h('div', { class: 'meta' }, meta) : null,
        e.source === 'nl' || e.source === 'dsl' || e.source === 'example' ? h('pre', {}, e.delta) : null));
    }
    if (this.transient !== null) {
      const t = this.transient;
      el.append(h('div', { class: `entry ${t.state}`, 'data-ts': t.ts }, h('div', { class: 'req' }, h('span', { class: 'who' }, 'You:'), t.request), h('pre', {}, t.text)));
    }
    el.scrollTop = el.scrollHeight;
  }

  /** Draw every open window again (each skips itself while the user types in it). */
  private renderPanel(): void {
    this.renderWindows([], false);
  }

  private renderWindows(skip: WindowId[], force: boolean): void {
    for (const id of WINDOW_IDS) {
      if (!skip.includes(id) && this.hud.isOpen(id)) {
        this.renderWindow(id, force);
      }
    }
  }

  /** Draw one window's content; unless forced, not while the user types in it. */
  renderWindow(id: WindowId, force: boolean): void {
    const p = this.hud.windowBody(id);
    if (p === undefined || !this.hud.isOpen(id)) {
      return;
    }
    const focused = document.activeElement;
    const typing = focused instanceof HTMLTextAreaElement || (focused instanceof HTMLInputElement && (focused.type === 'text' || focused.type === 'search'));
    if (!force && typing && p.contains(focused)) {
      return; // do not clobber in-progress edits
    }
    if (id === 'poses') {
      // the pose builder keeps its own elements and redraws only what changed
      this.gallery.render(p, force);
      return;
    }
    if (id === 'figure') {
      // so does the figure window, whose preview canvas must persist
      this.figureWindow.render(p, force);
      return;
    }
    const scroll = p.scrollTop;
    // columns that scroll on their own (marked data-scroll-key) keep their
    // place too
    const kept = new Map<string, number>();
    for (const el of p.querySelectorAll<HTMLElement>('[data-scroll-key]')) {
      kept.set(el.dataset['scrollKey'] ?? '', el.scrollTop);
    }
    p.replaceChildren();
    switch (id) {
      case 'scene':
        this.renderScenePanel(p);
        break;
      case 'camera':
        this.renderCameraPanel(p);
        break;
      case 'settings':
        this.renderSettingsPanel(p);
        break;
    }
    p.scrollTop = scroll;
    for (const el of p.querySelectorAll<HTMLElement>('[data-scroll-key]')) {
      const top = kept.get(el.dataset['scrollKey'] ?? '');
      if (top !== undefined) {
        el.scrollTop = top;
      }
    }
  }

  private renderScenePanel(p: HTMLElement): void {
    const ta = h('textarea', { class: 'scene-text', spellcheck: 'false', 'aria-label': 'Scene script' });
    ta.value = serializeScene(this.doc);
    const errs = h('div', { class: 'errors' }, this.sceneErrors.join('\n'));
    const apply = (): void => {
      const r = parseScene(ta.value, this.ctx);
      if (r.doc === null) {
        this.sceneErrors = r.errors.map((e) => `line ${e.line}: ${e.message}`);
        errs.textContent = this.sceneErrors.join('\n');
        return;
      }
      this.sceneErrors = [];
      const entry = this.history.push({ source: 'scene', request: 'edited the scene script', delta: '# (whole scene replaced)', before: this.doc, after: r.doc, coalesceKey: null, attempts: 0 });
      this.entryTimes.set(entry.id, Date.now());
      ta.blur();
      this.setDoc(r.doc);
    };
    const editor = h('div', { class: 'scene-editor' },
      h('h3', {}, 'Scene script'),
      h('p', { class: 'muted' }, 'The whole scene as readable commands. Edit and press Apply; it follows the same rules as chat commands.'),
      ta,
      h('div', { class: 'row' },
        h('button', { class: 'primary', onclick: apply }, 'Apply script'),
        h('button', { onclick: () => this.runExample('title "Untitled"', 'new scene', true) }, 'New'),
      ),
      errs,
    );
    const list = h('div', { class: 'lib-list' });
    const show = (): void => {
      const searching = this.sceneFilter.trim().length > 0;
      const sections = SCENE_SECTIONS
        .filter((s) => this.sceneCategory === 'all' || s.id === this.sceneCategory)
        .map((s) => ({ s, shown: s.scenes.filter((ex) => matchesFilter(this.sceneFilter, ex.label, ex.request)) }))
        .filter(({ shown }) => shown.length > 0)
        .map(({ s, shown }) => librarySection(this.sceneSections, s.title, h('div', { class: 'scene-list' }, ...shown.map((ex) => h('button', {
          class: 'scene-item',
          title: ex.request,
          onclick: () => this.runExampleScene(ex),
        },
        h('span', { class: 'scene-item-name' }, ex.label),
        h('span', { class: 'scene-item-desc' }, ex.request)))), { count: shown.length, forceOpen: searching }));
      list.replaceChildren(...(sections.length > 0 ? sections : [libraryEmpty(this.sceneFilter)]));
    };
    show();
    const library = h('div', { class: 'scene-library', 'data-scroll-key': 'scene-library' },
      h('h3', {}, 'Scene library'),
      h('p', { class: 'muted' }, 'Click a scene to build it (a refinement adds to the current scene).'),
      librarySearch(this.sceneFilter, 'Search by name or description', 'Search scenes', (v) => {
        this.sceneFilter = v;
        show();
      }),
      libraryTabs<'all' | SceneCategory>([
        { id: 'all', label: 'All' },
        { id: 'examples', label: 'Examples' },
        { id: 'tests', label: 'Test scenes' },
      ], this.sceneCategory, (id) => {
        this.sceneCategory = id;
        this.renderWindow('scene', true);
      }),
      list,
      libraryIO('scenes', 'Scene files (.scene.txt) hold the whole scene as its script, as shown on the left. Importing one replaces the current scene, as an undoable step.', [
        h('button', { class: 'small', onclick: () => this.importScene() }, 'Import a scene file'),
        h('button', { class: 'small', onclick: () => this.downloadText(serializeScene(this.doc), `${slug(this.doc.title)}.scene.txt`) }, 'Export this scene'),
      ]),
    );
    p.append(h('div', { class: 'scenewin' }, editor, library));
  }

  /** The selected figure's editing controls, under the figure window's preview. */
  private renderFigureControls(p: HTMLElement): void {
    const f = this.doc.figures.find((q) => q.id === this.selected);
    if (f === undefined) {
      p.append(h('p', { class: 'muted' }, 'Select a figure to edit its pose, placement, joints and body here.'));
      return;
    }
    const id = f.id;
    const ui = (delta: string, key: string | null, desc: string): void => {
      const errs = this.commit(delta, 'ui', desc, { coalesceKey: key ?? undefined, skip: ['figure'] });
      if (errs.length > 0) {
        this.status(errs.join('; '), true);
      }
    };
    const entry = this.catalog.get(f.model);
    const bp = bodyParams(f);

    p.append(h('h3', {}, `Figure: ${id}`));
    p.append(checkbox('Show body part labels', this.settings.showParts, (v) => {
      this.settings.showParts = v;
      this.saveSettings();
      this.viewport.setOverlay({ parts: v });
    }));
    p.append(h('p', { class: 'muted' },
      `${entry?.label ?? f.model}, ${f.body.replace(/_/g, ' ')} body${Object.keys(f.bodyOverrides).length > 0 ? ' (adjusted below)' : ''}. `,
      'To change the model or body type, choose one in the library and press Replace.'));

    p.append(h('h3', {}, 'Pose'));
    const lib = libraryFor(this.doc.poses);
    const current = poseName(f.pose);
    const options = wholeBodyPoses(lib).map((x) => ({ value: x.name, label: `${x.name.replace(/_/g, ' ')}${x.description.length > 0 ? ` - ${x.description}` : ''}` }));
    if (!options.some((o) => o.value === current)) {
      const remix = decomposeRemix(lib, f.pose);
      options.unshift({ value: current, label: remix !== null ? `remix of ${remix.base.replace(/_/g, ' ')}` : current.replace(/_/g, ' ') });
    }
    p.append(selectField('pose', options, current, (v) => {
      ui(`pose ${id} ${v}`, null, `pose ${v}`);
      this.renderPanel();
    }));
    if (f.pose.k === 'call' && f.pose.args.some((a) => a.name !== 'phase')) {
      p.append(h('p', { class: 'muted' }, h('code', {}, formatPoseExpr(f.pose))));
    }
    p.append(h('div', { class: 'row' },
      h('button', {
        class: 'small',
        title: 'Open this pose in the pose builder: see how it is built and remix it',
        onclick: () => {
          this.gallery.loadFromFigure();
          this.hud.openWindow('poses');
        },
      }, 'Recipe and remix ', h('kbd', {}, 'L')),
    ));
    if (lib.get(current)?.params.some((x) => x.name === 'phase') === true) {
      p.append(slider({ label: 'stride moment', min: 0, max: 0.99, step: 0.01, value: poseArgNumber(f.pose, 'phase') ?? 0, onInput: (v) => ui(`phase ${id} ${fmt(v)}`, `phase:${id}`, 'phase') }));
    }
    const composed = this.composed(f.pose);
    for (const side of ['left', 'right'] as const) {
      const shape = f.hands[side] ?? handShapeOf(composed.dofs, side) ?? 'relaxed';
      p.append(selectField(`${side} hand`, HAND_SHAPES.map((s) => ({ value: s, label: s })), shape, (v) => ui(`hand ${id} ${side} ${v}`, null, `${side} hand ${v}`)));
    }
    for (const eff of Object.keys(f.reaches)) {
      p.append(h('div', { class: 'row' }, h('span', { class: 'muted' }, `${eff.replace(/_/g, ' ')} is placed by a reach`),
        h('button', { class: 'small', onclick: () => { ui(`release ${id} ${eff}`, null, `release ${eff}`); this.renderPanel(); } }, 'release')));
    }
    if (f.look !== null) {
      p.append(h('div', { class: 'row' }, h('span', { class: 'muted' }, 'looking at a target'), h('button', { class: 'small', onclick: () => { ui(`look ${id} forward`, null, 'look forward'); this.renderPanel(); } }, 'look forward')));
    }

    p.append(h('h3', {}, 'Placement'));
    p.append(slider({ label: 'x', min: -20, max: 20, step: 0.05, value: f.x, onInput: (v) => ui(`place ${id} at ${fmt(v)} ${fmt(this.fig(id)?.z ?? f.z)}`, `place:${id}`, 'moved') }));
    p.append(slider({ label: 'z', min: -20, max: 20, step: 0.05, value: f.z, onInput: (v) => ui(`place ${id} at ${fmt(this.fig(id)?.x ?? f.x)} ${fmt(v)}`, `place:${id}`, 'moved') }));
    p.append(slider({ label: 'facing', min: -180, max: 180, step: 1, value: Math.round(facingDeg(this.doc, f)), highlight: f.facing.kind !== 'angle', onInput: (v) => ui(`face ${id} ${fmt(v)}`, `face:${id}`, 'turned') }));
    p.append(slider({ label: 'standing on', min: 0, max: 2, step: 0.01, value: f.elevation, format: (v) => `${v}m`, onInput: (v) => ui(`elevate ${id} ${fmt(v)}`, `elev:${id}`, 'elevated') }));

    p.append(h('h3', {}, 'Joints'), h('p', { class: 'muted' }, 'Highlighted values override the pose. A limb with a reach is placed automatically.'));
    const base = composed.dofs;
    for (const j of JOINTS) {
      const det = h('details', { class: 'joint' });
      const overridden = j.dofs.some((d) => f.joints[`${j.name}.${d.name}`] !== undefined);
      det.append(h('summary', {}, j.name.replace(/_/g, ' '), overridden ? ' *' : ''));
      for (const d of j.dofs) {
        const key = `${j.name}.${d.name}`;
        const val = f.joints[key] ?? base[key] ?? 0;
        det.append(slider({
          label: d.name.replace(/_/g, ' '), min: d.min, max: d.max, step: 1, value: Math.round(val * 10) / 10,
          highlight: f.joints[key] !== undefined,
          onInput: (v) => ui(`set ${id} ${j.name} ${d.name} ${fmt(v)}`, `set:${id}:${key}`, `${j.name} ${d.name}`),
        }));
      }
      if (overridden) {
        det.append(h('button', { class: 'small', onclick: (e: Event) => { e.preventDefault(); ui(`reset ${id} ${j.name}`, null, `reset ${j.name}`); this.renderPanel(); } }, 'reset'));
      }
      p.append(det);
    }

    p.append(h('h3', {}, 'Body'));
    if (entry?.kind !== 'human') {
      p.append(h('p', { class: 'muted' }, 'This rigged model only follows height. Switch the model to "Human figure" for full body shaping.'));
    }
    const ranges: [keyof BodyParams, string, number, number, number, (v: number) => string][] = [
      ['height', 'height', 0.8, 2.2, 0.01, (v) => `${v.toFixed(2)} m`],
      ['age', 'age', 3, 90, 1, (v) => `${v} years`],
      ['femininity', 'male - female', 0, 1, 0.05, (v) => (v < 0.2 ? 'male' : v > 0.8 ? 'female' : 'mixed')],
      // ranges over which the MakeHuman weight and muscle targets change
      // (src/rig/makehuman.ts); values beyond have no further effect
      ['build', 'weight', 0.64, 1.36, 0.01, (v) => (v < 0.9 ? 'slim' : v > 1.15 ? 'heavy' : 'average')],
      ['muscle', 'muscle', 0.58, 1.42, 0.01, (v) => (v < 0.9 ? 'soft' : v > 1.15 ? 'muscular' : 'average')],
      ['bust', 'chest / bust', 60, 140, 1, (v) => `${v} cm`],
      ['hip', 'hips', 60, 140, 1, (v) => `${v} cm`],
      ['heads', 'stylize: heads tall', 0, 9, 0.1, (v) => (v < 1.5 ? 'natural' : v.toFixed(1))],
      ['leg_length', 'stylize: leg length', 0.8, 1.3, 0.01, (v) => v.toFixed(2)],
    ];
    for (const [k, label, min, max, step, format] of ranges) {
      if (entry?.kind !== 'human' && k !== 'height') {
        continue;
      }
      p.append(slider({ label, min, max, step, value: bp[k], format, highlight: f.bodyOverrides[k] !== undefined, onInput: (v) => ui(`body ${id} ${k} ${fmt(v)}`, `body:${id}:${k}`, `body ${k}`) }));
    }
    p.append(h('div', { class: 'row', style: 'margin-top:8px' },
      h('button', { class: 'small', onclick: () => { ui(`reset ${id} all`, null, 'reset pose adjustments'); this.renderPanel(); } }, 'reset adjustments'),
      h('button', { class: 'small', onclick: () => this.deleteSelected() }, 'remove figure'),
    ));
  }

  private fig(id: string): Figure | undefined {
    return this.doc.figures.find((q) => q.id === id);
  }

  /** A figure's pose as joint angles, before figure-level edits. */
  private composed(pose: PoseExpr): ComposedPose {
    try {
      return composePose(libraryFor(this.doc.poses), pose);
    } catch {
      return composePose(libraryFor([]), { k: 'word', w: 'stand' });
    }
  }

  private renderCameraPanel(win: HTMLElement): void {
    // the camera rig (the same widget as the floating panel, docked here
    // while the window is open) | the camera, light and look controls
    const rigCol = h('div', { class: 'camwin-rig' });
    const p = h('div', { class: 'camwin-controls', 'data-scroll-key': 'camera-controls' });
    win.append(h('div', { class: 'camwin' }, rigCol, p));
    this.hud.dockRig(rigCol);
    const c = this.doc.camera;
    const cam = (delta: string, key: string | null, desc: string): void => {
      const errs = this.commit(delta, 'ui', desc, { coalesceKey: key ?? undefined, skip: ['camera'] });
      if (errs.length > 0) {
        this.status(errs.join('; '), true);
      }
    };
    p.append(h('h3', {}, 'Lens'));
    p.append(slider({ label: 'focal length', min: 12, max: 200, step: 1, value: c.lens, format: (v) => `${v}mm`, onInput: (v) => cam(`camera lens ${v}mm`, 'cam:lens', 'lens') }));
    p.append(h('div', { class: 'btns' }, ...[16, 24, 35, 50, 85, 135].map((mm) => h('button', { class: 'small', onclick: () => { cam(`camera lens ${mm}mm`, null, `lens ${mm}mm`); this.renderPanel(); } }, `${mm}mm`))));
    p.append(h('p', { class: 'muted' }, 'Wide (16-24mm) exaggerates perspective; 50mm is natural; 85mm+ flattens, good for portraits.'));
    p.append(h('h3', {}, 'Focus'));
    p.append(checkbox('Depth of field blur', c.dof, (v) => cam(`camera dof ${v ? 'on' : 'off'}`, null, 'dof')));
    p.append(selectField('aperture', [1.4, 1.8, 2, 2.8, 4, 5.6, 8, 11, 16, 22].map((n) => ({ value: String(n), label: `f/${n}${n <= 2 ? ' (very blurry background)' : n >= 11 ? ' (everything sharp)' : ''}` })), String(c.fstop), (v) => {
      cam(`camera aperture f/${v}`, null, `aperture f/${v}`);
      this.renderPanel();
    }));
    const focusOpts = [{ value: 'auto', label: 'auto (what you aim at)' }, ...this.doc.figures.map((f) => ({ value: `${f.id}.face`, label: `${f.id} (face)` }))];
    const focusVal = c.focus.kind === 'target' && c.focus.target.kind === 'part' ? `${c.focus.target.figure}.${c.focus.target.part}` : 'auto';
    p.append(selectField('focus on', focusOpts, focusVal, (v) => cam(`camera focus ${v}`, null, `focus ${v}`)));
    p.append(slider({ label: 'focus distance', min: 0.3, max: 30, step: 0.1, value: c.focus.kind === 'distance' ? c.focus.meters : 5, highlight: c.focus.kind === 'distance', format: (v) => `${v}m`, onInput: (v) => cam(`camera focus ${fmt(v)}`, 'cam:focus', 'focus distance') }));

    p.append(h('h3', {}, 'Framing'));
    p.append(selectField('frame', ['free', '3:2', '2:3', '4:5', '5:4', '1:1', '16:9', '9:16'].map((x) => ({ value: x, label: x === 'free' ? 'free (whole screen)' : x })), c.frame, (v) => cam(`camera frame ${v}`, null, `frame ${v}`)));
    p.append(checkbox('Rule of thirds guide (while panels are shown)', this.settings.showThirds, (v) => {
      this.settings.showThirds = v;
      this.saveSettings();
      this.viewport.setOverlay({ thirds: v });
    }));
    p.append(selectField('horizon line', [
      { value: 'off', label: 'off' },
      { value: 'interact', label: 'while panels are shown' },
      { value: 'always', label: 'always (also while looking)' },
    ], this.settings.horizon, (v) => {
      this.settings.horizon = v as HorizonMode;
      this.saveSettings();
      this.viewport.setOverlay({ horizon: this.settings.horizon });
    }));
    p.append(slider({ label: 'tilt (dutch)', min: -35, max: 35, step: 1, value: c.roll, format: (v) => `${v} deg`, onInput: (v) => cam(`camera roll ${v}`, 'cam:roll', 'roll') }));
    p.append(slider({ label: 'height', min: 0.05, max: 12, step: 0.05, value: c.y, format: (v) => `${v}m`, onInput: (v) => cam(`camera height ${fmt(v)}`, 'cam:height', 'camera height') }));
    if (this.selected !== null) {
      const sel = this.selected;
      p.append(h('div', { class: 'btns' },
        h('button', { class: 'small', onclick: () => cam(`camera orbit ${sel} azimuth 20 elevation 5`, null, `frame ${sel}`) }, `front of ${sel}`),
        h('button', { class: 'small', onclick: () => cam(`camera orbit ${sel} azimuth 180 elevation 5`, null, `behind ${sel}`) }, 'from behind'),
        h('button', { class: 'small', onclick: () => cam(`camera orbit ${sel} azimuth 30 elevation -25`, null, `low angle on ${sel}`) }, 'low angle'),
        h('button', { class: 'small', onclick: () => cam(`camera orbit ${sel} azimuth 20 elevation 55`, null, `high angle on ${sel}`) }, 'high angle'),
      ));
    }
    p.append(h('div', { class: 'row', style: 'margin-top:8px' }, h('button', { class: 'primary', onclick: () => void this.saveImage() }, 'Save image')));

    p.append(h('h3', {}, 'Light and look'));
    const l = this.doc.light;
    p.append(slider({ label: 'sun direction', min: -180, max: 180, step: 1, value: l.azimuth, format: (v) => `${v} deg`, onInput: (v) => cam(`light azimuth ${v}`, 'light:az', 'light') }));
    p.append(slider({ label: 'sun height', min: 2, max: 90, step: 1, value: l.elevation, format: (v) => `${v} deg`, onInput: (v) => cam(`light elevation ${v}`, 'light:el', 'light') }));
    p.append(slider({ label: 'sun strength', min: 0, max: 6, step: 0.1, value: l.intensity, onInput: (v) => cam(`light intensity ${fmt(v)}`, 'light:in', 'light') }));
    p.append(slider({ label: 'fill light', min: 0, max: 1.5, step: 0.05, value: l.fill, onInput: (v) => cam(`light fill ${fmt(v)}`, 'light:fill', 'light') }));
    p.append(selectField('shading', RENDER_STYLES.map((s) => ({ value: s, label: s === 'flat' ? 'flat (low poly planes)' : s === 'toon' ? 'toon (3-tone shadows)' : 'smooth' })), this.doc.style, (v) => cam(`style ${v}`, null, `style ${v}`)));
    p.append(selectField('ground', GROUND_KINDS.map((s) => ({ value: s, label: s })), this.doc.ground, (v) => cam(`ground ${v}`, null, `ground ${v}`)));
  }

  private renderSettingsPanel(p: HTMLElement): void {
    // one group of settings at a time, under tabs
    p.append(h('div', { class: 'settings-tabs' }, libraryTabs<SettingsTab>([
      { id: 'general', label: 'General' },
      { id: 'keys', label: 'Quick keys' },
      { id: 'panels', label: 'Panels' },
      { id: 'model', label: 'Language model' },
      { id: 'credits', label: 'Models' },
    ], this.settingsTab, (id) => {
      this.settingsTab = id;
      this.renderWindow('settings', true);
    })));
    switch (this.settingsTab) {
      case 'general':
        this.renderSettingsGeneral(p);
        break;
      case 'keys':
        this.renderSettingsKeys(p);
        break;
      case 'panels':
        p.append(h('h3', {}, 'Panels'), this.hud.panels.menu());
        break;
      case 'model':
        this.renderSettingsModel(p);
        break;
      case 'credits':
        this.renderSettingsCredits(p);
        break;
    }
  }

  private renderSettingsModel(p: HTMLElement): void {
    const s = this.settings.provider;
    p.append(h('h3', {}, 'Language model'));
    p.append(h('p', { class: 'muted' }, 'Plain-language requests are translated into scene commands by a language model. Typed commands never need one.'));
    p.append(selectField('provider', [
      { value: 'none', label: 'None (commands only)' },
      { value: 'ollama', label: 'Ollama (local, native API)' },
      { value: 'openai', label: 'OpenAI-compatible (LM Studio, llama.cpp, vLLM, hosted...)' },
      { value: 'anthropic', label: 'Anthropic API' },
    ], s.kind, (v) => {
      const kind = v as ProviderKind;
      this.settings.provider = { ...PROVIDER_DEFAULTS[kind], apiKey: kind === s.kind ? s.apiKey : '' };
      this.saveSettings();
      this.renderPanel();
    }));
    if (s.kind !== 'none') {
      const text = (label: string, key: 'model' | 'baseUrl' | 'apiKey', type = 'text'): HTMLElement => {
        const input = h('input', { type, value: s[key], 'aria-label': label, autocomplete: 'off' });
        input.addEventListener('change', () => {
          this.settings.provider = { ...this.settings.provider, [key]: input.value.trim() };
          this.saveSettings();
        });
        return h('div', { class: 'field' }, h('label', {}, label), input);
      };
      p.append(text('model', 'model'), text('base URL', 'baseUrl'), text('API key', 'apiKey', 'password'));
      p.append(h('p', { class: 'muted' }, 'The key is kept in this browser\'s localStorage and sent only to the base URL above.'));
      if (s.kind === 'openai') {
        p.append(h('div', { class: 'btns' },
          h('button', { class: 'small', onclick: () => this.setProvider({ kind: 'openai', baseUrl: 'http://localhost:1234/v1', model: 'local-model' }) }, 'LM Studio'),
          h('button', { class: 'small', onclick: () => this.setProvider({ kind: 'openai', baseUrl: 'http://localhost:8080/v1', model: 'default' }) }, 'llama.cpp'),
        ));
      }
      if (s.kind === 'ollama' || s.kind === 'openai') {
        p.append(h('p', { class: 'muted' }, 'Local servers must allow this page\'s origin (LM Studio: enable CORS; Ollama: OLLAMA_ORIGINS).'));
      }
    }
  }

  private renderSettingsKeys(p: HTMLElement): void {
    p.append(h('h3', {}, 'Quick keys'));
    p.append(h('p', { class: 'muted' },
      'Keys 1 to 9 (also on the Actions panel) pose the selected figure. Each holds a label and a pose, which may be a remix built in the Poses window. Click a key to edit it, or drop a pose on it from the Poses window or another key. Kept in this browser, for every scene.'));
    p.append(this.quickKeyEditor.render());
  }

  private renderSettingsGeneral(p: HTMLElement): void {
    p.append(h('h3', {}, 'Display'));
    p.append(checkbox('Figure name tags', this.settings.showNames, (v) => {
      this.settings.showNames = v;
      this.saveSettings();
      this.viewport.setOverlay({ names: v });
    }));
    p.append(checkbox('Body part labels on the selected figure', this.settings.showParts, (v) => {
      this.settings.showParts = v;
      this.saveSettings();
      this.viewport.setOverlay({ parts: v });
    }));
    p.append(slider({
      label: 'mouse sensitivity', min: 0.03, max: 0.3, step: 0.01, value: this.viewport.controller.sensitivity,
      onInput: (v) => {
        this.viewport.controller.sensitivity = v;
      },
    }));
  }

  private renderSettingsCredits(p: HTMLElement): void {
    p.append(h('h3', {}, 'Models'));
    p.append(h('p', { class: 'muted' }, 'Models and custom figures (.glb, .vrm, .fbx) are in the figure library of the Figure window ',
      h('button', { class: 'small', onclick: () => this.hud.openWindow('figure') }, 'Figure ', h('kbd', {}, 'C')), '.'));
    p.append(h('h3', {}, 'Model credits'));
    p.append(h('ul', { class: 'models' }, ...this.catalog.entries.filter((e) => e.credit !== null || e.source.length > 0).map((e) => h('li', {},
      h('b', {}, e.label), ' ',
      e.credit !== null
        ? h('span', { class: 'muted' }, `${creditText(e.credit)}${e.source.length > 0 ? `; ${e.source}` : ''} `, e.credit.url.length > 0 ? h('a', { href: e.credit.url, target: '_blank', rel: 'noopener noreferrer' }, 'source') : null)
        : h('span', { class: 'muted' }, `(${e.source})`)))));
  }

  private setProvider(patch: Partial<ProviderSettings>): void {
    this.settings.provider = { ...this.settings.provider, ...patch };
    this.saveSettings();
    this.renderPanel();
  }

  private saveSettings(): void {
    lsSet(LS_SETTINGS, JSON.stringify(this.settings));
    this.renderLog();
  }

  // ------------------------------------------------------------------ files

  private bindFileDrop(): void {
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      const files = [...(e.dataTransfer?.files ?? [])].filter((f) => MODEL_FILE_RE.test(f.name));
      for (const f of files) {
        void this.importModel(f);
      }
    });
  }

  private async importModel(file: File): Promise<void> {
    this.status(`importing ${file.name}...`, false);
    try {
      const e = await this.catalog.importFile(file);
      this.status(`imported model "${e.id}"; it is in the figure library (C)`, false);
      this.renderPanel();
    } catch (err) {
      this.status(err instanceof Error ? err.message : String(err), true);
    }
  }

  private pickModelFile(): void {
    const input = h('input', { type: 'file', accept: '.glb,.vrm,.fbx' });
    input.addEventListener('change', () => {
      const f = input.files?.[0];
      if (f !== undefined) {
        void this.importModel(f);
      }
    });
    input.click();
  }

  private importScene(): void {
    const input = h('input', { type: 'file', accept: '.txt,text/plain' });
    input.addEventListener('change', () => {
      const f = input.files?.[0];
      if (f === undefined) {
        return;
      }
      void f.text().then((text) => {
        const r = parseScene(text, this.ctx);
        if (r.doc === null) {
          this.sceneErrors = r.errors.map((e) => `line ${e.line}: ${e.message}`);
          this.renderPanel();
          return;
        }
        const entry = this.history.push({ source: 'scene', request: `imported ${f.name}`, delta: '# (whole scene replaced)', before: this.doc, after: r.doc, coalesceKey: null, attempts: 0 });
        this.entryTimes.set(entry.id, Date.now());
        this.setDoc(r.doc);
      });
    });
    input.click();
  }

  private downloadText(text: string, name: string): void {
    this.download(new Blob([text], { type: 'text/plain' }), name);
  }

  private download(blob: Blob, name: string): void {
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: name });
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  private async saveImage(): Promise<void> {
    try {
      const blob = await this.viewport.snapshot();
      const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
      const name = `${slug(this.doc.title)}-${stamp}.png`;
      this.download(blob, name);
      this.status(`Saved ${name}`, false);
    } catch (e) {
      this.status(e instanceof Error ? e.message : String(e), true);
    }
  }
}

function round(n: number, d: number): number {
  const k = Math.pow(10, d);
  return Math.round(n * k) / k;
}

function slug(s: string): string {
  const r = s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return r.length > 0 ? r : 'scene';
}
