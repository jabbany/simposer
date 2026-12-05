// The pieces every library column shares (the figure library, the pose
// library and the scene library, each on the right of its window), so they
// look and behave the same: a search box, category tabs, sections under
// headings that collapse and expand (remembered in the browser), and an
// "Import and export" block at the bottom.

import { lsGet, lsSet } from '../app/storage.ts';
import { h } from './dom.ts';

/** True when every word of the filter appears in one of the texts (case ignored). */
export function matchesFilter(filter: string, ...texts: string[]): boolean {
  const words = filter.trim().toLowerCase().split(/\s+/).filter((w) => w.length > 0);
  if (words.length === 0) {
    return true;
  }
  const hay = texts.join(' ').toLowerCase().replace(/_/g, ' ');
  return words.every((w) => hay.includes(w.replace(/_/g, ' ')));
}

/** The search box of a library; `onInput` runs on every keystroke. */
export function librarySearch(value: string, placeholder: string, label: string, onInput: (value: string) => void): HTMLInputElement {
  const input = h('input', { type: 'search', class: 'lib-search', placeholder, value, 'aria-label': label });
  input.addEventListener('input', () => onInput(input.value));
  return input;
}

export interface LibraryTab<T extends string> {
  id: T;
  label: string;
}

/** The category tabs of a library. */
export function libraryTabs<T extends string>(tabs: LibraryTab<T>[], active: T, onSelect: (id: T) => void): HTMLElement {
  return h('div', { class: 'lib-tabs', role: 'tablist' }, ...tabs.map((t) => h('button', {
    class: `small${t.id === active ? ' active' : ''}`,
    role: 'tab',
    'aria-selected': t.id === active ? 'true' : 'false',
    onclick: () => onSelect(t.id),
  }, t.label)));
}

/**
 * Which sections of one library are collapsed, kept in the browser under
 * `simposer.libraryCollapsed.<library>`.
 */
export class SectionState {
  private readonly key: string;
  private readonly collapsed: Set<string>;

  constructor(library: string) {
    this.key = `simposer.libraryCollapsed.${library}`;
    this.collapsed = new Set();
    const raw = lsGet(this.key);
    if (raw === null) {
      return;
    }
    try {
      const data: unknown = JSON.parse(raw);
      if (Array.isArray(data)) {
        for (const v of data) {
          if (typeof v === 'string') {
            this.collapsed.add(v);
          }
        }
      }
    } catch {
      // unreadable: every section starts open
    }
  }

  isCollapsed(section: string): boolean {
    return this.collapsed.has(section);
  }

  toggle(section: string): void {
    if (!this.collapsed.delete(section)) {
      this.collapsed.add(section);
    }
    lsSet(this.key, JSON.stringify([...this.collapsed]));
  }
}

export interface SectionOptions {
  /** shown after the title, as "(n)" */
  count?: number;
  /** open whatever its saved state (a search is showing its matches) */
  forceOpen?: boolean;
}

/**
 * A library section: a heading that collapses and expands it, and its
 * content. The section's key is its title.
 */
export function librarySection(state: SectionState, title: string, content: Node, opts: SectionOptions = {}): HTMLElement {
  const open = opts.forceOpen === true || !state.isCollapsed(title);
  const body = h('div', { class: 'lib-section-body' }, content);
  const section = h('section', { class: `lib-section${open ? '' : ' collapsed'}` });
  const head = h('button', {
    class: 'lib-section-head',
    'aria-expanded': open ? 'true' : 'false',
    title: open ? 'Collapse this section' : 'Expand this section',
    onclick: () => {
      state.toggle(title);
      const nowOpen = section.classList.toggle('collapsed') === false;
      head.setAttribute('aria-expanded', nowOpen ? 'true' : 'false');
      head.title = nowOpen ? 'Collapse this section' : 'Expand this section';
    },
  },
  h('span', { class: 'lib-chevron', 'aria-hidden': 'true' }),
  h('span', { class: 'lib-section-title' }, title),
  opts.count !== undefined ? h('span', { class: 'lib-count' }, String(opts.count)) : null);
  section.append(head, body);
  return section;
}

/**
 * The "Import and export" block at the bottom of a library: a note and its
 * buttons, folded away until opened.
 */
export function libraryIO(what: string, note: Node | string, buttons: (HTMLElement | null)[], extra: Node | null = null): HTMLElement {
  return h('details', { class: 'lib-io' },
    h('summary', {}, `Import and export ${what}`),
    h('p', { class: 'muted' }, note),
    extra,
    h('div', { class: 'btns' }, ...buttons));
}

/** A placeholder for a library whose search or tab shows nothing. */
export function libraryEmpty(filter: string): HTMLElement {
  return h('p', { class: 'muted lib-empty' }, filter.trim().length > 0 ? `Nothing matches "${filter.trim()}".` : 'Nothing here yet.');
}
