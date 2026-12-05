// Heads-up display with two modes, designed so the reference view stays clean:
//
//   Look mode (mouse captured): no interface at all. Moving the mouse looks
//     around; a small aim dot and the name of the figure under it appear only
//     while the mouse moves. WASD walks, click selects, P takes a snapshot.
//   Interact mode (mouse free; Esc, holding Ctrl, opening a window or the
//     chat): panels appear around the edges without covering the picture:
//     selected figure, camera rig diagram, chat, the shortcut bar, the
//     Actions panel with the quick pose keys 1 to 9.
//     Click empty scene (or "Look") to go back to look mode.
//
// Releasing Ctrl while the cursor is over a panel keeps interact mode, so
// panels can be clicked without holding Ctrl (macOS turns Ctrl+click into a
// right-click).

import { Vector2 } from 'three';
import type { SceneDoc } from '../dsl/types.ts';
import { formatDefinition, formatPoseExpr, parsePoseExpr, poseName } from '../pose/lang/ast.ts';
import { evaluatePose } from '../pose/lang/evaluate.ts';
import { libraryFor } from '../pose/lang/library.ts';
import type { Viewport } from '../render/viewport.ts';
import { isEditable } from '../render/cameraController.ts';
import { QUICK_KEY_COUNT } from '../app/quickPoses.ts';
import type { QuickPose, QuickPoses } from '../app/quickPoses.ts';
import { CameraRig } from './cameraRig.ts';
import { h } from './dom.ts';
import { PanelManager } from './panels.ts';
import type { PanelSpec } from './panels.ts';
import { bindPoseDrop, setPoseDrag } from './poseGallery.ts';

export type WindowId = 'figure' | 'poses' | 'camera' | 'scene' | 'settings';

export const WINDOW_IDS: WindowId[] = ['figure', 'poses', 'camera', 'scene', 'settings'];

const WINDOW_SPECS: PanelSpec[] = [
  { id: 'figure', title: 'Figure', key: 'C', kind: 'window', place: { h: 'right', v: 'top', x: 330, y: 14 }, size: { w: 860, h: (vh) => vh - 130 }, shown: false },
  { id: 'poses', title: 'Poses', key: 'L', kind: 'window', place: { h: 'center', v: 'top', x: 0, y: 56 }, size: { w: 1180, h: (vh) => Math.min(860, vh - 160) }, shown: false },
  // opens where the camera rig panel sits, which it takes into its first column
  { id: 'camera', title: 'Camera', key: 'V', kind: 'window', place: { h: 'right', v: 'top', x: 14, y: 14 }, size: { w: 760, h: (vh) => vh - 150 }, shown: false },
  { id: 'scene', title: 'Scene', key: 'J', kind: 'window', place: { h: 'right', v: 'top', x: 370, y: 54 }, size: { w: 900, h: (vh) => vh - 170 }, shown: false },
  { id: 'settings', title: 'Settings', key: 'O', kind: 'window', place: { h: 'right', v: 'top', x: 390, y: 74 }, size: { w: 420, h: (vh) => vh - 190 }, shown: false },
];

/** The fixed HUD pieces, by element id. */
const BOX_SPECS: [string, PanelSpec][] = [
  ['target-frame', { id: 'target', title: 'Selected figure', kind: 'box', place: { h: 'left', v: 'top', x: 14, y: 14 }, shown: true }],
  ['rig', { id: 'rig', title: 'Camera rig', kind: 'box', place: { h: 'right', v: 'top', x: 14, y: 14 }, shown: true }],
  ['chat', { id: 'chat', title: 'Chat', kind: 'box', place: { h: 'left', v: 'bottom', x: 14, y: 104 }, shown: true }],
  ['bottom-center', { id: 'shortcuts', title: 'Shortcut bar', kind: 'box', place: { h: 'center', v: 'bottom', x: 0, y: 14 }, shown: true }],
  ['actions', { id: 'actions', title: 'Actions (quick keys)', kind: 'box', place: { h: 'right', v: 'bottom', x: 14, y: 14 }, shown: true }],
  ['toolbar', { id: 'tools', title: 'Toolbar', kind: 'box', place: { h: 'center', v: 'top', x: 0, y: 14 }, shown: true }],
  ['help', { id: 'help', title: 'Help', key: 'H', kind: 'box', place: { h: 'center', v: 'top', x: 0, y: 60 }, shown: false }],
  ['panels-menu', { id: 'panels', title: 'Panels menu', key: 'M', kind: 'box', place: { h: 'center', v: 'top', x: 0, y: 60 }, shown: false }],
];

export interface HudHost {
  readonly viewport: Viewport;
  getDoc(): SceneDoc;
  getSelection(): { figure: string | null; part: string | null };
  select(figure: string | null, part: string | null): void;
  /** pose the selected figure with a pose expression */
  applyPose(pose: string): void;
  getQuickPoses(): QuickPoses;
  setQuickPose(index: number, qp: QuickPose | null): void;
  /** open the quick keys in the Settings window, optionally editing one */
  openQuickKeys(editKey: number | null): void;
  addFigureAt(x: number, z: number): void;
  grabMove(x: number, z: number): void;
  grabRotate(deg: number): void;
  grabEnd(cancel: boolean): void;
  deleteSelected(): void;
  frameSelected(): void;
  undo(): void;
  redo(): void;
  send(): Promise<void>;
  snapshot(): Promise<void>;
  /** draw a window's content (when it opens, or when asked to) */
  renderWindow(id: WindowId, force: boolean): void;
  /** called when switching between look and interact mode */
  onModeChange(interacting: boolean): void;
  status(message: string, isError: boolean): void;
}

/** A fixed action of the shortcut bar. */
interface UtilitySlot {
  key: string;
  code: string;
  label: string;
  title: string;
  action: () => void;
  needsTarget: boolean;
}

const DEG = Math.PI / 180;

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (el === null) {
    throw new Error(`missing #${id}`);
  }
  return el;
}

const CONTROLS: [string, string][] = [
  ['Click scene', 'look around (mouse captured); click again to select a figure'],
  ['Esc', 'free the mouse and show the panels'],
  ['hold Ctrl', 'free the mouse while held'],
  ['W A S D', 'walk the camera, Shift faster'],
  ['Q / E', 'down / up'],
  ['Arrows', 'slow, precise moves (Alt + arrows: precise turning)'],
  ['Wheel', 'zoom the lens (Alt + wheel: dolly)'],
  ['P', 'snapshot: save the framed view as an image'],
  ['Enter', 'describe a scene or change in plain words'],
  ['1 - 9', 'pose the selected figure (choose the poses in the Poses window)'],
  ['N / G / F / Del', 'add a figure / move it / frame it / remove it'],
  ['Tab', 'select the next figure (Shift+Tab: previous)'],
  ['C L V J O', 'figure, poses, camera, scene, settings windows'],
  ['M', 'panels menu: show, hide and reset panels'],
  ['Alt + drag', 'move any panel (windows also move by their title bar and resize by their corner)'],
  ['Ctrl+Z', 'undo (Ctrl+Shift+Z redo)'],
  ['H', 'show or hide this help'],
];

export class Hud {
  readonly panels: PanelManager;
  private readonly host: HudHost;
  private readonly rig: CameraRig;
  private readonly canvas: HTMLCanvasElement;
  private readonly lockSupported: boolean;
  private captured = false;
  private intentionalRelease = false;
  private ctrlHeld = false;
  private overInteractive = false;
  private rightDrag = false;
  private touchDrag: { x: number; y: number; moved: number } | null = null;
  private grabbing = false;
  private chatActive = false;
  private lastMouse = new Vector2(0, 0);
  private lastMouseClient = { x: 0, y: 0 };
  private aimTimer = 0;
  private grabTimer = 0;
  private rigTimer = 0;
  private lastLookMove = 0;
  private readonly utilities: UtilitySlot[];
  /** what the Actions panel was last drawn from, to redraw it only when that changes */
  private barKey = '';

  private readonly prompt = $('prompt') as HTMLTextAreaElement;
  private readonly chat = $('chat');
  private readonly aimLabel = $('aim-label');
  private readonly crosshair = $('crosshair');
  private readonly hints = $('hints');
  private readonly rigBox = $('rig');
  private readonly rigBody = $('rig-body');
  private readonly shortcutbar = $('shortcutbar');
  private readonly actions = $('actions');
  private readonly help = $('help');
  private readonly flash = $('flash');

  constructor(host: HudHost) {
    this.host = host;
    this.canvas = host.viewport.renderer.domElement;
    this.lockSupported = 'requestPointerLock' in HTMLElement.prototype && window.matchMedia('(pointer: fine)').matches;
    this.rig = new CameraRig(host);
    this.utilities = [
      { key: 'L', code: 'KeyL', label: 'Poses', title: 'Pose builder and library: every pose recipe, building and saving poses (L)', action: () => this.toggleWindow('poses'), needsTarget: false },
      { key: 'N', code: 'KeyN', label: 'Add figure', title: 'Add a figure where you aim (N)', action: () => this.addFigure(), needsTarget: false },
      { key: 'G', code: 'KeyG', label: 'Move', title: 'Move the selected figure (G)', action: () => this.toggleGrab(), needsTarget: true },
      { key: 'F', code: 'KeyF', label: 'Frame', title: 'Frame the selected figure (F)', action: () => this.host.frameSelected(), needsTarget: true },
      { key: 'Del', code: 'Delete', label: 'Remove', title: 'Remove the selected figure (Del)', action: () => this.host.deleteSelected(), needsTarget: true },
    ];
    this.help.append(h('table', {}, ...CONTROLS.map(([k, v]) => h('tr', {}, h('td', {}, k), h('td', {}, v)))));
    const interact = $('interact');
    this.panels = new PanelManager(interact);
    for (const [elId, spec] of BOX_SPECS) {
      this.panels.addBox(spec, $(elId));
    }
    for (const spec of WINDOW_SPECS) {
      this.panels.addWindow(spec);
    }
    this.panels.onToggle = (id, shown) => {
      // keep the menu's checkboxes in step with the panels, and its copy in
      // the Settings window
      this.renderPanelsMenu();
      if (id !== 'settings') {
        this.host.renderWindow('settings', false);
      }
      if (id === 'camera' && !shown) {
        this.undockRig();
      }
      if (shown) {
        this.release();
        if ((WINDOW_IDS as string[]).includes(id)) {
          this.host.renderWindow(id as WindowId, true);
        }
      }
      this.updateMode();
    };
    this.renderPanelsMenu();
    this.bind();
    this.renderShortcuts();
    this.renderActions();
    this.updateMode();
  }

  // ------------------------------------------------------------ capture

  private requestCapture(): void {
    if (!this.lockSupported || this.captured) {
      return;
    }
    try {
      const r = this.canvas.requestPointerLock() as unknown;
      if (r instanceof Promise) {
        r.catch(() => this.updateMode());
      }
    } catch {
      this.updateMode();
    }
  }

  private release(): void {
    if (this.captured) {
      this.intentionalRelease = true;
      document.exitPointerLock();
    }
  }

  private onLockChange(): void {
    const was = this.captured;
    this.captured = document.pointerLockElement === this.canvas;
    if (this.captured) {
      this.panels.hide('help');
      this.panels.hide('panels');
      this.host.viewport.controller.releaseKeys();
    }
    this.intentionalRelease = false;
    if (was !== this.captured) {
      this.aimLabel.classList.remove('show');
      this.crosshair.classList.remove('on-target');
      this.host.onModeChange(!this.captured);
    }
    this.updateMode();
  }

  get interacting(): boolean {
    return !this.captured;
  }

  private updateMode(): void {
    document.body.classList.toggle('captured', this.captured);
    const sel = this.host.getSelection().figure;
    let text: string;
    if (this.grabbing) {
      text = '<b>Moving</b>: aim to place, <b>wheel</b> rotates, <b>click</b> or <b>G</b> drops, <b>Esc</b> cancels';
    } else if (!this.lockSupported) {
      text = '<b>Drag</b> to look around, <b>tap</b> a figure to select it';
    } else {
      text = '<b>Click the scene</b> to look around &middot; <b>Enter</b> describe a change &middot; <b>H</b> help';
      if (sel === null) {
        text += ' &middot; <b>N</b> add a figure';
      }
    }
    this.hints.innerHTML = text;
    for (const el of [...this.shortcutbar.querySelectorAll<HTMLElement>('.slot'), ...this.actions.querySelectorAll<HTMLElement>('.slot')]) {
      el.classList.toggle('disabled', el.dataset['needsTarget'] === '1' && sel === null);
    }
  }

  // ------------------------------------------------------------ windows and chat

  /** Open a window (or bring it to the front) and draw it. */
  openWindow(id: WindowId): void {
    if (this.panels.isShown(id)) {
      this.panels.bringToFront(id);
      this.host.renderWindow(id, true);
      return;
    }
    this.panels.show(id);
  }

  isOpen(id: WindowId): boolean {
    return this.panels.isShown(id);
  }

  windowBody(id: WindowId): HTMLElement | undefined {
    return this.panels.body(id);
  }

  /**
   * Show the camera rig in a column of the Camera window: its body (the
   * same widget, so the two never differ) moves there, and the floating rig
   * panel steps aside until the window closes. The panel's shown or hidden
   * setting is left as it is.
   */
  dockRig(column: HTMLElement): void {
    column.append(this.rigBody);
    this.rigBox.classList.add('docked');
  }

  private undockRig(): void {
    this.rigBox.append(this.rigBody);
    this.rigBox.classList.remove('docked');
  }

  private toggleWindow(id: WindowId): void {
    this.panels.toggle(id);
  }

  private renderPanelsMenu(): void {
    const el = $('panels-menu');
    el.replaceChildren(
      h('div', { class: 'panels-menu-head' }, h('b', {}, 'Panels'), h('button', { class: 'small', onclick: () => this.panels.hide('panels') }, 'Close')),
      this.panels.menu());
  }

  openChat(): void {
    this.chatActive = true;
    this.release();
    this.host.viewport.controller.releaseKeys();
    this.prompt.focus();
  }

  private closeChat(): void {
    this.chatActive = false;
    this.prompt.blur();
    this.updateMode();
  }

  private toggleHelp(): void {
    this.panels.toggle('help');
  }

  // ------------------------------------------------------------ actions

  private selectedOrWarn(): string | null {
    const sel = this.host.getSelection().figure;
    if (sel === null) {
      this.host.status('Select a figure first: aim at it and click (or press Tab).', true);
    }
    return sel;
  }

  private runUtility(s: UtilitySlot): void {
    if (s.needsTarget && this.selectedOrWarn() === null) {
      return;
    }
    s.action();
  }

  /** Quick pose key `index` (0 for key 1): pose the figure, or choose a pose if the key is empty. */
  private runQuickPose(index: number): void {
    const qp = this.host.getQuickPoses()[index] ?? null;
    if (qp === null) {
      this.host.openQuickKeys(index);
      return;
    }
    const problem = this.quickPoseProblem(qp);
    if (problem !== null) {
      this.host.status(`Key ${index + 1} (${qp.label}): ${problem}`, true);
      return;
    }
    if (this.selectedOrWarn() === null) {
      return;
    }
    this.host.applyPose(qp.pose);
  }

  /** Why a quick key's pose cannot be used in this scene, or null. */
  private quickPoseProblem(qp: QuickPose): string | null {
    try {
      evaluatePose(libraryFor(this.host.getDoc().poses), parsePoseExpr(qp.pose));
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  private aimNdc(): Vector2 {
    return this.captured || !this.lockSupported ? new Vector2(0, 0) : this.lastMouse.clone();
  }

  private addFigure(): void {
    const vp = this.host.viewport;
    const hit = vp.groundAt(this.aimNdc(), 30);
    const cam = vp.controller.pose;
    // no ground under the aim point (looking up): place 3 m ahead
    const x = hit?.x ?? cam.x + Math.sin(cam.yaw * DEG) * 3;
    const z = hit?.z ?? cam.z + Math.cos(cam.yaw * DEG) * 3;
    this.host.addFigureAt(x, z);
  }

  private toggleGrab(): void {
    if (this.grabbing) {
      this.grabbing = false;
      this.host.grabEnd(false);
    } else if (this.selectedOrWarn() !== null) {
      this.grabbing = true;
    }
    this.updateMode();
  }

  private cycleTarget(dir: 1 | -1): void {
    const doc = this.host.getDoc();
    if (doc.figures.length === 0) {
      return;
    }
    const cam = this.host.viewport.controller.pose;
    // order by angle from the view direction so Tab starts with what you look at
    const scored = doc.figures.map((f) => {
      const a = Math.atan2(f.x - cam.x, f.z - cam.z) / DEG;
      const d = Math.abs(((a - cam.yaw + 540) % 360) - 180) + Math.hypot(f.x - cam.x, f.z - cam.z) * 0.5;
      return { id: f.id, d };
    }).sort((a, b) => a.d - b.d);
    const cur = this.host.getSelection().figure;
    const i = scored.findIndex((s) => s.id === cur);
    const next = scored[(i + dir + scored.length) % scored.length] ?? scored[0];
    if (next !== undefined) {
      this.host.select(next.id, null);
    }
  }

  async snapshot(): Promise<void> {
    this.flash.classList.remove('go');
    void this.flash.offsetWidth; // restart the animation
    this.flash.classList.add('go');
    await this.host.snapshot();
  }

  // ------------------------------------------------------------ input

  private bind(): void {
    document.addEventListener('pointerlockchange', () => this.onLockChange());
    document.addEventListener('pointerlockerror', () => {
      this.host.status('Could not capture the mouse; click the scene to try again.', true);
      this.updateMode();
    });

    document.addEventListener('mousemove', (e) => {
      if (this.captured) {
        this.host.viewport.controller.look(e.movementX, e.movementY);
        this.lastLookMove = performance.now();
        return;
      }
      this.lastMouse = this.host.viewport.ndcFromClient(e.clientX, e.clientY);
      this.lastMouseClient = { x: e.clientX, y: e.clientY };
      const t = e.target instanceof Element ? e.target : null;
      this.overInteractive = t !== null && t.closest('#interact > *, .name-tag, .part-label') !== null;
      if (this.rightDrag) {
        this.host.viewport.controller.look(e.movementX, e.movementY);
      }
    });
    this.canvas.addEventListener('mousedown', (e) => {
      if (!this.lockSupported) {
        return;
      }
      if (e.button === 2) {
        if (this.captured) {
          // right click: inspect what is under the aim point
          const hit = this.host.viewport.pickAt(new Vector2(0, 0));
          if (hit !== null) {
            this.host.select(hit.figure, hit.part);
            this.openWindow('figure');
          }
        } else {
          this.rightDrag = true;
        }
        return;
      }
      if (e.button !== 0) {
        return;
      }
      if (this.grabbing) {
        this.toggleGrab();
        return;
      }
      if (this.captured) {
        const hit = this.host.viewport.pickAt(new Vector2(0, 0));
        this.host.select(hit?.figure ?? null, hit?.part ?? null);
        return;
      }
      // interact mode: click a figure to select it, click empty space to look around
      const hit = this.host.viewport.pickAt(this.host.viewport.ndcFromClient(e.clientX, e.clientY));
      if (hit !== null && !e.ctrlKey) {
        this.host.select(hit.figure, hit.part);
      } else if (hit === null) {
        if (this.chatActive) {
          this.closeChat();
        }
        this.requestCapture();
      }
    });
    window.addEventListener('mouseup', (e) => {
      if (e.button === 2) {
        this.rightDrag = false;
      }
    });
    this.canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (this.grabbing) {
        this.host.grabRotate(e.deltaY > 0 ? -10 : 10);
      } else if (e.altKey) {
        this.host.viewport.controller.dolly(-e.deltaY * 0.004);
      } else {
        this.host.viewport.controller.zoom(e.deltaY);
      }
    }, { passive: false });

    // touch / no pointer lock: drag to look, tap to select
    this.canvas.addEventListener('pointerdown', (e) => {
      if (this.lockSupported) {
        return;
      }
      this.touchDrag = { x: e.clientX, y: e.clientY, moved: 0 };
      this.canvas.setPointerCapture(e.pointerId);
    });
    this.canvas.addEventListener('pointermove', (e) => {
      if (this.touchDrag === null) {
        return;
      }
      const dx = e.clientX - this.touchDrag.x;
      const dy = e.clientY - this.touchDrag.y;
      this.touchDrag = { x: e.clientX, y: e.clientY, moved: this.touchDrag.moved + Math.abs(dx) + Math.abs(dy) };
      this.host.viewport.controller.look(-dx, -dy);
    });
    this.canvas.addEventListener('pointerup', (e) => {
      if (this.touchDrag === null) {
        return;
      }
      if (this.touchDrag.moved < 6) {
        const hit = this.host.viewport.pickAt(this.host.viewport.ndcFromClient(e.clientX, e.clientY));
        this.host.select(hit?.figure ?? null, hit?.part ?? null);
      }
      this.touchDrag = null;
    });

    // macOS turns Ctrl+click into a context-menu click; treat it as a normal click on controls
    document.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (!e.ctrlKey || this.captured) {
        return;
      }
      const t = e.target instanceof Element ? e.target.closest('button, summary, input[type=checkbox], select, .name-tag, .part-label') : null;
      if (t instanceof HTMLSelectElement) {
        t.focus();
      } else if (t instanceof HTMLElement) {
        t.click();
      }
    });

    window.addEventListener('keydown', (e) => this.onKeyDown(e));
    window.addEventListener('keyup', (e) => {
      if (e.key === 'Control' && this.ctrlHeld) {
        this.ctrlHeld = false;
        const typing = isEditable(document.activeElement);
        if (!this.overInteractive && !typing && this.panels.topWindow() === null && !this.chatActive) {
          this.requestCapture();
        }
        this.updateMode();
      }
    });
    window.addEventListener('blur', () => {
      this.ctrlHeld = false;
      this.rightDrag = false;
    });

    // chat box
    this.prompt.addEventListener('focus', () => {
      this.chatActive = true;
    });
    this.prompt.addEventListener('blur', () => {
      this.chatActive = false;
    });
    this.prompt.addEventListener('input', () => {
      this.prompt.style.height = 'auto';
      this.prompt.style.height = `${Math.min(140, this.prompt.scrollHeight)}px`;
    });
    this.prompt.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        if (this.prompt.value.trim().length > 0) {
          void this.host.send();
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.closeChat();
      }
    });
    $('send').addEventListener('click', () => void this.host.send());
    $('undo').addEventListener('click', () => this.host.undo());
    $('redo').addEventListener('click', () => this.host.redo());
    $('history-btn').addEventListener('click', () => {
      this.chat.classList.toggle('expanded');
      const log = $('chat-log');
      log.scrollTop = log.scrollHeight;
    });
    $('snapshot').addEventListener('click', () => void this.snapshot());
    $('look-btn').addEventListener('click', () => this.requestCapture());
    $('help-btn').addEventListener('click', () => this.toggleHelp());
    $('panels-btn').addEventListener('click', () => this.panels.toggle('panels'));
    for (const b of document.querySelectorAll<HTMLButtonElement>('#toolbar [data-window]')) {
      b.addEventListener('click', () => this.toggleWindow((b.dataset['window'] ?? 'figure') as WindowId));
    }
  }

  private onKeyDown(e: KeyboardEvent): void {
    if (e.key === 'Control') {
      if (!this.ctrlHeld) {
        this.ctrlHeld = true;
        this.release();
        this.updateMode();
      }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ') {
      if (isEditable(e.target)) {
        return;
      }
      e.preventDefault();
      if (e.shiftKey) {
        this.host.redo();
      } else {
        this.host.undo();
      }
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey || isEditable(e.target)) {
      return;
    }
    switch (e.code) {
      case 'Enter':
      case 'NumpadEnter':
        e.preventDefault();
        this.openChat();
        return;
      case 'Escape':
        if (this.grabbing) {
          this.grabbing = false;
          this.host.grabEnd(true);
          this.updateMode();
        } else if (this.panels.isShown('help')) {
          this.panels.hide('help');
        } else if (this.panels.isShown('panels')) {
          this.panels.hide('panels');
        } else if (this.panels.topWindow() !== null) {
          this.panels.hide(this.panels.topWindow() ?? '');
        } else if (this.host.getSelection().figure !== null) {
          this.host.select(null, null);
        }
        return;
      case 'Tab':
        e.preventDefault();
        this.cycleTarget(e.shiftKey ? -1 : 1);
        return;
      case 'KeyP':
        void this.snapshot();
        return;
      case 'KeyH':
        this.toggleHelp();
        return;
      case 'KeyC':
        this.toggleWindow('figure');
        return;
      case 'KeyV':
        this.toggleWindow('camera');
        return;
      case 'KeyJ':
        this.toggleWindow('scene');
        return;
      case 'KeyO':
        this.toggleWindow('settings');
        return;
      case 'KeyM':
        this.panels.toggle('panels');
        return;
      case 'Backspace':
        this.host.deleteSelected();
        return;
      default: {
        const digit = /^Digit([1-9])$/.exec(e.code);
        if (digit !== null) {
          e.preventDefault();
          this.runQuickPose(Number(digit[1]) - 1);
          return;
        }
        const s = this.utilities.find((x) => x.code === e.code);
        if (s !== undefined) {
          e.preventDefault();
          this.runUtility(s);
        }
      }
    }
  }

  // ------------------------------------------------------------ rendering

  /** The shortcut bar: the utilities, which do not change. */
  private renderShortcuts(): void {
    this.shortcutbar.replaceChildren(...this.utilities.map((s) => h('button', {
      class: 'slot utility',
      title: s.title,
      'data-pose': '',
      'data-needs-target': s.needsTarget ? '1' : '0',
      onclick: () => this.runUtility(s),
    }, h('span', { class: 'k' }, s.key), s.label)));
  }

  /**
   * The Actions panel: the quick pose keys, from the host's configuration,
   * in a 3 by 3 grid. A key accepts a pose dropped on it from the pose
   * builder or another key; "edit" opens them in the Settings window.
   */
  private renderActions(): void {
    const els: HTMLElement[] = [];
    const lib = libraryFor(this.host.getDoc().poses);
    const qps = this.host.getQuickPoses();
    for (let i = 0; i < QUICK_KEY_COUNT; i++) {
      const qp = qps[i] ?? null;
      const key = String(i + 1);
      let canonical = '';
      let problem: string | null = null;
      if (qp !== null) {
        try {
          const expr = parsePoseExpr(qp.pose);
          evaluatePose(lib, expr);
          canonical = formatPoseExpr(expr);
        } catch (e) {
          problem = e instanceof Error ? e.message : String(e);
        }
      }
      let title: string;
      if (qp === null) {
        title = `Key ${key} is empty: click to give it a pose (Settings), or drag one here from the Poses window (L)`;
      } else if (problem !== null) {
        title = `${qp.label}: ${qp.pose} (${key}) cannot be used in this scene: ${problem}`;
      } else {
        const desc = lib.get(qp.pose.trim())?.description ?? qp.pose;
        title = `${qp.label}: ${desc} (${key}). Drag a pose here to replace it.`;
      }
      const btn = h('button', {
        class: `slot${qp === null ? ' empty' : ''}${problem !== null ? ' invalid' : ''}`,
        title,
        'data-pose': canonical,
        'data-needs-target': qp !== null && problem === null ? '1' : '0',
        onclick: () => this.runQuickPose(i),
      }, h('span', { class: 'k' }, key), qp?.label ?? '+');
      if (qp !== null) {
        setPoseDrag(btn, qp);
      }
      bindPoseDrop(btn, (dropped) => this.host.setQuickPose(i, dropped));
      els.push(btn);
    }
    this.actions.replaceChildren(
      h('div', { class: 'actions-head' },
        h('span', {}, 'Actions'),
        h('button', { class: 'small', title: 'Edit the quick keys in the Settings window (O)', onclick: () => this.host.openQuickKeys(null) }, 'edit')),
      h('div', { class: 'actions-grid' }, ...els));
  }

  /** Called by the app whenever the document, selection or quick keys change. */
  refresh(): void {
    const doc = this.host.getDoc();
    const key = `${JSON.stringify(this.host.getQuickPoses())}\n${doc.poses.map((d) => formatDefinition(d).join('\n')).join('\n')}`;
    if (key !== this.barKey) {
      this.barKey = key;
      this.renderActions();
    }
    const sel = this.host.getSelection().figure;
    const fig = doc.figures.find((f) => f.id === sel);
    const current = fig === undefined ? '' : formatPoseExpr(fig.pose);
    const name = fig === undefined ? '' : poseName(fig.pose);
    for (const el of this.actions.querySelectorAll<HTMLElement>('.slot')) {
      const pose = el.dataset['pose'] ?? '';
      // a key with a bare pose name also lights up at another phase of that pose
      el.classList.toggle('active', pose.length > 0 && (pose === current || (/^[a-z_][a-z0-9_]*$/.test(pose) && pose === name)));
    }
    this.updateMode();
  }

  /** Per-frame update from the viewport loop. */
  onFrame(dt: number): void {
    // the aim dot shows only briefly after the mouse moves in look mode
    const recent = performance.now() - this.lastLookMove < 1200;
    this.crosshair.classList.toggle('show', this.captured && (recent || this.grabbing));
    this.aimTimer -= dt;
    if (this.aimTimer <= 0) {
      this.aimTimer = 0.1;
      this.updateAim(recent);
    }
    if (this.grabbing) {
      this.grabTimer -= dt;
      if (this.grabTimer <= 0) {
        this.grabTimer = 0.06;
        const p = this.host.viewport.groundAt(this.aimNdc(), 30);
        if (p !== null) {
          this.host.grabMove(p.x, p.z);
        }
      }
    }
    if (!this.captured) {
      this.rigTimer -= dt;
      if (this.rigTimer <= 0) {
        this.rigTimer = 1 / 30;
        this.rig.update();
      }
    }
  }

  private updateAim(recent: boolean): void {
    const vp = this.host.viewport;
    const usable = this.captured ? recent : this.lockSupported && !this.overInteractive;
    const hit = usable && !this.grabbing ? vp.pickAt(this.aimNdc()) : null;
    this.crosshair.classList.toggle('on-target', hit !== null);
    this.aimLabel.classList.toggle('show', hit !== null);
    if (hit === null) {
      return;
    }
    if (this.captured) {
      this.aimLabel.style.left = '50%';
      this.aimLabel.style.top = 'calc(50% + 16px)';
    } else {
      this.aimLabel.style.left = `${this.lastMouseClient.x}px`;
      this.aimLabel.style.top = `${this.lastMouseClient.y + 20}px`;
    }
    const part = hit.part === null ? '' : ` ${String.fromCharCode(183)} ${hit.part.replace(/_/g, ' ')}`; // middle dot
    this.aimLabel.replaceChildren(h('b', {}, hit.figure), part);
  }
}
