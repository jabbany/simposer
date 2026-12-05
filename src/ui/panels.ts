// Panels: the boxes and windows of the interface, each placed, shown and
// hidden on its own. Boxes are the fixed HUD pieces (selected figure, chat,
// camera rig, shortcut bar, Actions panel, toolbar, help, panels menu); windows (figure,
// poses, camera, scene, settings) have a title bar and can be resized by
// their corner handle.
//
// Holding Alt and dragging moves any panel; a window also moves by its title
// bar. Requiring Alt for boxes keeps ordinary clicks and drags on their
// controls from moving them by accident. A panel is anchored to the nearest
// edges of the view when dropped, so it stays in place when the view is
// resized. Places, sizes and what is shown are kept in the browser.

import { lsGet, lsSet } from '../app/storage.ts';
import { h } from './dom.ts';

export interface Anchor {
  h: 'left' | 'right' | 'center';
  v: 'top' | 'bottom';
  /** distance from the left or right edge, or from the center for 'center' (px) */
  x: number;
  /** distance from the top or bottom edge (px) */
  y: number;
}

export interface Size {
  w: number;
  h: number;
}

export interface PanelSpec {
  id: string;
  title: string;
  /** key that shows or hides the panel, for labels */
  key?: string;
  kind: 'box' | 'window';
  place: Anchor;
  /** default size of a window; the height may be a function of the view height */
  size?: { w: number; h: number | ((viewHeight: number) => number) };
  shown: boolean;
}

interface PanelState {
  place: Anchor | null;
  size: Size | null;
  shown: boolean;
}

const LS_LAYOUT = 'simposer.layout';
const MIN_VISIBLE = 48;

/** Smallest window size when resizing by its corner (px). */
const MIN_WINDOW_W = 280;
const MIN_WINDOW_H = 180;

interface Drag {
  id: string;
  el: HTMLElement;
  pointer: number;
  /** 'move' drags the panel; 'resize' drags a window's bottom-right corner */
  mode: 'move' | 'resize';
  /** move: pointer offset from the panel's top-left corner; resize: pointer offset from its bottom-right corner */
  dx: number;
  dy: number;
}

export class PanelManager {
  /** called when a panel is shown or hidden (windows render their content when shown) */
  onToggle: (id: string, shown: boolean) => void = () => {};
  private readonly container: HTMLElement;
  private readonly specs = new Map<string, PanelSpec>();
  private readonly els = new Map<string, HTMLElement>();
  private readonly bodies = new Map<string, HTMLElement>();
  private state: Record<string, PanelState> = {};
  /** panels from back to front */
  private order: string[] = [];
  private drag: Drag | null = null;
  /** set for the moment between the end of a drag and the click it causes */
  private suppressClick = false;
  private saveTimer: number | null = null;

  constructor(container: HTMLElement) {
    this.container = container;
    this.state = this.load();
    container.addEventListener('pointerdown', (e) => this.onPointerDown(e), true);
    window.addEventListener('pointermove', (e) => this.onPointerMove(e));
    window.addEventListener('pointerup', (e) => this.onPointerUp(e));
    window.addEventListener('pointercancel', (e) => this.onPointerUp(e));
    window.addEventListener('click', (e) => {
      if (this.suppressClick) {
        this.suppressClick = false;
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);
    window.addEventListener('resize', () => {
      for (const id of this.specs.keys()) {
        this.apply(id);
      }
    });
    // Alt held: show which panels can be moved
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Alt') {
        this.ensureGrips();
        document.body.classList.add('layout-mode');
      }
    });
    window.addEventListener('keyup', (e) => {
      if (e.key === 'Alt') {
        document.body.classList.remove('layout-mode');
      }
    });
    window.addEventListener('blur', () => document.body.classList.remove('layout-mode'));
  }

  // ------------------------------------------------------------ registration

  /**
   * Manage an existing element as a box panel. It gets a grip like a window's
   * title bar, shown only while Alt is held, to say it can be dragged.
   */
  addBox(spec: PanelSpec, el: HTMLElement): void {
    this.register(spec, el);
    this.ensureGrips();
  }

  /**
   * Give every box its grip again; boxes that redraw their content lose it.
   * A box whose visible frame is a child (the shortcut bar inside its panel,
   * which also holds the hints) marks that child `data-grip-host`.
   */
  private ensureGrips(): void {
    for (const [id, el] of this.els) {
      if (this.specs.get(id)?.kind !== 'box') {
        continue;
      }
      const host = el.querySelector<HTMLElement>(':scope > [data-grip-host]') ?? el;
      if (host.querySelector(':scope > .panel-grip') === null) {
        host.append(h('span', { class: 'panel-grip', 'aria-hidden': 'true' }));
      }
    }
  }

  /** Create a window panel; returns its body, where its content goes. */
  addWindow(spec: PanelSpec): HTMLElement {
    const body = h('div', { class: 'window-body' });
    const el = h('section', { class: 'hud-window', 'aria-label': spec.title },
      h('header', { class: 'window-head', title: 'Drag to move' },
        h('span', { class: 'grip', 'aria-hidden': 'true' }),
        h('span', { class: 'window-title' }, spec.title),
        spec.key !== undefined ? h('kbd', {}, spec.key) : null,
        h('span', { class: 'spacer' }),
        h('button', { class: 'small', title: `Close${spec.key !== undefined ? ` (${spec.key})` : ''}`, onclick: () => this.hide(spec.id) }, 'Close')),
      body,
      h('span', { class: 'window-resize', title: 'Drag to resize', 'aria-hidden': 'true' }));
    this.container.append(el);
    this.bodies.set(spec.id, body);
    this.register(spec, el);
    return body;
  }

  private register(spec: PanelSpec, el: HTMLElement): void {
    el.dataset['panel'] = spec.id;
    el.classList.add('panel');
    this.specs.set(spec.id, spec);
    this.els.set(spec.id, el);
    this.order.push(spec.id);
    if (this.state[spec.id] === undefined) {
      this.state[spec.id] = { place: null, size: null, shown: spec.shown };
    }
    this.apply(spec.id);
  }

  // ------------------------------------------------------------ queries

  body(id: string): HTMLElement | undefined {
    return this.bodies.get(id);
  }

  isShown(id: string): boolean {
    return this.state[id]?.shown ?? false;
  }

  isWindow(id: string): boolean {
    return this.specs.get(id)?.kind === 'window';
  }

  /** Open windows, frontmost last. */
  shownWindows(): string[] {
    return this.order.filter((id) => this.isWindow(id) && this.isShown(id));
  }

  topWindow(): string | null {
    const w = this.shownWindows();
    return w[w.length - 1] ?? null;
  }

  // ------------------------------------------------------------ showing

  show(id: string): void {
    this.setShown(id, true);
    this.bringToFront(id);
  }

  hide(id: string): void {
    this.setShown(id, false);
  }

  toggle(id: string): void {
    if (this.isShown(id)) {
      this.hide(id);
    } else {
      this.show(id);
    }
  }

  private setShown(id: string, shown: boolean): void {
    const st = this.state[id];
    if (st === undefined || st.shown === shown) {
      return;
    }
    st.shown = shown;
    this.apply(id);
    this.persist();
    this.onToggle(id, shown);
  }

  bringToFront(id: string): void {
    this.order = [...this.order.filter((x) => x !== id), id];
    this.order.forEach((pid, i) => {
      const el = this.els.get(pid);
      if (el !== undefined) {
        el.style.zIndex = String(10 + i);
      }
    });
  }

  /** Put every panel back in its default place and size, and show the default panels. */
  resetLayout(): void {
    for (const [id, spec] of this.specs) {
      const was = this.isShown(id);
      this.state[id] = { place: null, size: null, shown: spec.kind === 'window' ? was : spec.shown };
      this.apply(id);
      if (was !== this.isShown(id)) {
        this.onToggle(id, this.isShown(id));
      }
    }
    this.persist();
  }

  /** A list of every panel with a checkbox to show it, and a layout reset. */
  menu(): HTMLElement {
    const list = h('div', { class: 'panels-menu-list' });
    for (const [id, spec] of this.specs) {
      const input = h('input', { type: 'checkbox', checked: this.isShown(id) });
      input.addEventListener('change', () => (input.checked ? this.show(id) : this.hide(id)));
      list.append(h('label', {}, input, spec.title, spec.key !== undefined ? h('kbd', {}, spec.key) : null));
    }
    return h('div', {},
      list,
      h('p', { class: 'muted' }, 'Hold Alt and drag a panel to move it; drag a window by its title bar. Drag a window\'s corner to resize it.'),
      h('button', { class: 'small', onclick: () => this.resetLayout() }, 'Reset layout'));
  }

  // ------------------------------------------------------------ placement

  private defaultSize(spec: PanelSpec): Size | null {
    if (spec.size === undefined) {
      return null;
    }
    const vh = window.innerHeight;
    const hgt = typeof spec.size.h === 'function' ? spec.size.h(vh) : spec.size.h;
    return { w: Math.min(spec.size.w, window.innerWidth - 16), h: Math.min(hgt, vh - 16) };
  }

  private apply(id: string): void {
    const spec = this.specs.get(id);
    const el = this.els.get(id);
    const st = this.state[id];
    if (spec === undefined || el === undefined || st === undefined) {
      return;
    }
    el.classList.toggle('hidden', !st.shown);
    const a = st.place ?? spec.place;
    const s = el.style;
    // 'auto', not '': edges left empty would fall back to the stylesheet's
    // places and stretch the panel between two edges
    s.left = 'auto';
    s.right = 'auto';
    s.top = 'auto';
    s.bottom = 'auto';
    s.transform = 'none';
    if (a.h === 'left') {
      s.left = `${Math.max(0, a.x)}px`;
    } else if (a.h === 'right') {
      s.right = `${Math.max(0, a.x)}px`;
    } else {
      s.left = `calc(50% + ${a.x}px)`;
      s.transform = 'translateX(-50%)';
    }
    if (a.v === 'top') {
      s.top = `${Math.max(0, a.y)}px`;
    } else {
      s.bottom = `${Math.max(0, a.y)}px`;
    }
    const size = st.size ?? this.defaultSize(spec);
    if (spec.kind === 'window' && size !== null) {
      s.width = `${Math.min(size.w, window.innerWidth - 16)}px`;
      s.height = `${Math.min(size.h, window.innerHeight - 16)}px`;
    }
    if (st.shown) {
      this.keepVisible(id);
    }
  }

  /** After the view shrinks, pull a panel back so some of it can still be grabbed. */
  private keepVisible(id: string): void {
    const el = this.els.get(id);
    const st = this.state[id];
    if (el === undefined || st === undefined || st.place === null) {
      return;
    }
    const r = el.getBoundingClientRect();
    if (r.width === 0) {
      return;
    }
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (r.right < MIN_VISIBLE || r.left > vw - MIN_VISIBLE || r.top > vh - MIN_VISIBLE || r.top < 0) {
      st.place = this.anchorFor(Math.min(Math.max(r.left, 8 - r.width + MIN_VISIBLE), vw - MIN_VISIBLE), Math.min(Math.max(r.top, 0), vh - MIN_VISIBLE), r.width, r.height);
      this.apply(id);
    }
  }

  private anchorFor(left: number, top: number, w: number, hgt: number): Anchor {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const cx = left + w / 2;
    let a: Anchor['h'];
    let x: number;
    if (cx < vw * 0.38) {
      a = 'left';
      x = left;
    } else if (cx > vw * 0.62) {
      a = 'right';
      x = vw - (left + w);
    } else {
      a = 'center';
      x = cx - vw / 2;
    }
    const v: Anchor['v'] = top + hgt / 2 < vh / 2 ? 'top' : 'bottom';
    return { h: a, v, x: Math.round(x), y: Math.round(v === 'top' ? top : vh - (top + hgt)) };
  }

  // ------------------------------------------------------------ dragging
  //
  // While moving or resizing, the panel is placed by its left and top edges
  // in pixels, whatever it is anchored to, so a resize moves only the corner
  // being dragged (a panel anchored at the center or the right edge would
  // otherwise grow on both sides, or leftward). When the drag ends, the
  // panel is anchored again to the edges nearest its new place.

  private onPointerDown(e: PointerEvent): void {
    const t = e.target instanceof Element ? e.target : null;
    const el = t?.closest<HTMLElement>('[data-panel]') ?? null;
    if (el === null) {
      return;
    }
    const id = el.dataset['panel'] ?? '';
    this.bringToFront(id);
    const onTitle = t !== null && t.closest('.window-head') !== null && t.closest('button, input, select, a, kbd') === null;
    const onGrip = t !== null && t.closest('.panel-grip') !== null;
    const onResize = t !== null && t.closest('.window-resize') !== null;
    if (e.button !== 0 || (!e.altKey && !onTitle && !onGrip && !onResize)) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const r = el.getBoundingClientRect();
    this.drag = onResize
      ? { id, el, pointer: e.pointerId, mode: 'resize', dx: e.clientX - r.right, dy: e.clientY - r.bottom }
      : { id, el, pointer: e.pointerId, mode: 'move', dx: e.clientX - r.left, dy: e.clientY - r.top };
    el.classList.add(onResize ? 'resizing' : 'dragging');
    const s = el.style;
    s.transform = 'none';
    s.right = 'auto';
    s.bottom = 'auto';
    s.left = `${r.left}px`;
    s.top = `${r.top}px`;
  }

  private onPointerMove(e: PointerEvent): void {
    const d = this.drag;
    if (d === null || e.pointerId !== d.pointer) {
      return;
    }
    if (d.mode === 'resize') {
      // the top-left corner stays; the bottom-right follows the pointer,
      // within the view
      const r = d.el.getBoundingClientRect();
      const right = Math.min(e.clientX - d.dx, window.innerWidth - 8);
      const bottom = Math.min(e.clientY - d.dy, window.innerHeight - 8);
      d.el.style.width = `${Math.round(Math.max(MIN_WINDOW_W, right - r.left))}px`;
      d.el.style.height = `${Math.round(Math.max(MIN_WINDOW_H, bottom - r.top))}px`;
      return;
    }
    const w = d.el.offsetWidth;
    const left = Math.min(Math.max(e.clientX - d.dx, MIN_VISIBLE - w), window.innerWidth - MIN_VISIBLE);
    const top = Math.min(Math.max(e.clientY - d.dy, 0), window.innerHeight - MIN_VISIBLE);
    d.el.style.left = `${left}px`;
    d.el.style.top = `${top}px`;
  }

  private onPointerUp(e: PointerEvent): void {
    const d = this.drag;
    if (d === null || e.pointerId !== d.pointer) {
      return;
    }
    this.drag = null;
    d.el.classList.remove('dragging', 'resizing');
    // the panel moved with the pointer, so the control the drag started on is
    // still under it: the click that follows the release must not press it
    this.suppressClick = true;
    window.setTimeout(() => {
      this.suppressClick = false;
    }, 0);
    const r = d.el.getBoundingClientRect();
    const st = this.state[d.id];
    if (st !== undefined) {
      st.place = this.anchorFor(r.left, r.top, r.width, r.height);
      if (d.mode === 'resize') {
        st.size = { w: Math.round(r.width), h: Math.round(r.height) };
      }
      this.apply(d.id);
      this.persist();
    }
  }

  // ------------------------------------------------------------ persistence

  private load(): Record<string, PanelState> {
    const raw = lsGet(LS_LAYOUT);
    if (raw === null) {
      return {};
    }
    try {
      const data: unknown = JSON.parse(raw);
      if (typeof data !== 'object' || data === null) {
        return {};
      }
      const out: Record<string, PanelState> = {};
      for (const [id, v] of Object.entries(data as Record<string, unknown>)) {
        if (typeof v !== 'object' || v === null) {
          continue;
        }
        const o = v as Record<string, unknown>;
        out[id] = { place: isAnchor(o['place']) ? o['place'] : null, size: isSize(o['size']) ? o['size'] : null, shown: o['shown'] === true };
      }
      return out;
    } catch {
      return {};
    }
  }

  private persist(): void {
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
    }
    this.saveTimer = window.setTimeout(() => lsSet(LS_LAYOUT, JSON.stringify(this.state)), 200);
  }
}

function isAnchor(v: unknown): v is Anchor {
  if (typeof v !== 'object' || v === null) {
    return false;
  }
  const o = v as Record<string, unknown>;
  return (o['h'] === 'left' || o['h'] === 'right' || o['h'] === 'center') && (o['v'] === 'top' || o['v'] === 'bottom')
    && typeof o['x'] === 'number' && Number.isFinite(o['x']) && typeof o['y'] === 'number' && Number.isFinite(o['y']);
}

function isSize(v: unknown): v is Size {
  if (typeof v !== 'object' || v === null) {
    return false;
  }
  const o = v as Record<string, unknown>;
  return typeof o['w'] === 'number' && o['w'] > 50 && typeof o['h'] === 'number' && o['h'] > 50;
}
