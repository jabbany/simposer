// Offscreen renderer for previews: a figure (any model and body), posed from
// a pose expression and the figure's own edits, drawn into any 2D canvas. The
// pose builder uses it for its stage and recipe thumbnails, with the default
// mannequin; the figure window uses another instance for its preview and the
// figure library. Each instance has its own WebGL context, so previews never
// disturb the main viewport.

import {
  ACESFilmicToneMapping, BoxGeometry, CircleGeometry, Color, DirectionalLight, Group, HemisphereLight, Mesh,
  MeshStandardMaterial, PCFShadowMap, PerspectiveCamera, Scene, SRGBColorSpace, Vector3, WebGLRenderer,
} from 'three';
import type { Material, SkinnedMesh } from 'three';
import { bodyParams } from '../dsl/geometry.ts';
import type { Effector, BodyParams, HandShape } from '../dsl/vocab.ts';
import type { PoseExpr } from '../pose/lang/ast.ts';
import { handShapeChannels } from '../pose/lang/channels.ts';
import { composePose } from '../pose/lang/compose.ts';
import type { PoseLibrary } from '../pose/lang/evaluate.ts';
import type { ReachTarget, SolveInput } from '../pose/solve.ts';
import type { Catalog } from '../rig/catalog.ts';
import { solveOnRig } from '../rig/posing.ts';
import { Rig } from '../rig/rig.ts';
import { figureDepthMaterial, figureMaterial } from './materials.ts';

/** How the preview camera looks at the figure: degrees around and above, and a zoom factor. */
export interface PreviewView {
  yaw: number;
  pitch: number;
  zoom: number;
}

export const DEFAULT_VIEW: PreviewView = { yaw: 28, pitch: 10, zoom: 1 };

/** A figure to preview: a model of the catalog and its body. */
export interface PreviewFigure {
  model: string;
  body: BodyParams;
}

/**
 * A figure's own edits on top of its pose (see Figure in src/dsl/types.ts):
 * joint angles, hand shapes, and reaches to its own body parts. Reaches to
 * other figures, props or points, and the look target, need the scene and
 * are left out of previews.
 */
export interface FigureEdits {
  joints: Record<string, number>;
  hands: Partial<Record<'left' | 'right', HandShape>>;
  /** effector -> body part of the same figure */
  selfReaches: Partial<Record<Effector, string>>;
}

const DEG = Math.PI / 180;
const SEAT_HEIGHT = 0.46;
const BACKGROUND = 0x2b3038;
/** figures kept built at once; the least recently used unpinned one goes first */
const MAX_FIGURES = 3;

const LIMB_JOINT_PREFIX: Record<Effector, string[]> = {
  left_hand: ['left_arm.', 'left_elbow.'],
  right_hand: ['right_arm.', 'right_elbow.'],
  left_foot: ['left_leg.', 'left_knee.'],
  right_foot: ['right_leg.', 'right_knee.'],
};

interface Built {
  rig: Rig;
  material: Material;
  used: number;
}

export function previewKey(f: PreviewFigure, catalog: Catalog): string {
  // only the human figure follows every body parameter; rigged models follow the height
  return catalog.get(f.model)?.kind === 'human' ? `${f.model}|${JSON.stringify(f.body)}` : `${f.model}|${f.body.height}`;
}

export class PoseRenderer {
  private readonly catalog: Catalog;
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(28, 1, 0.05, 60);
  private readonly root = new Group();
  private readonly seat: Mesh;
  private readonly sun = new DirectionalLight(0xffffff, 2.2);
  private readonly figures = new Map<string, Built>();
  private readonly loading = new Map<string, Promise<string>>();
  private active = '';
  private pinned = '';
  private useCounter = 0;
  private defaultLoad: Promise<void> | null = null;
  private posedKey = '';
  private readonly min = new Vector3(-0.3, 0, -0.3);
  private readonly max = new Vector3(0.3, 1.75, 0.3);
  private readonly work = document.createElement('canvas');

  constructor(catalog: Catalog) {
    this.catalog = catalog;
    this.renderer = new WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(1);
    this.renderer.outputColorSpace = SRGBColorSpace;
    this.renderer.toneMapping = ACESFilmicToneMapping;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = PCFShadowMap;
    this.scene.background = new Color(BACKGROUND);

    this.sun.position.set(2.5, 5, 4);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(1024, 1024);
    this.sun.shadow.bias = -0.0005;
    this.sun.shadow.normalBias = 0.02;
    const sc = this.sun.shadow.camera;
    sc.left = -1.6;
    sc.right = 1.6;
    sc.top = 1.6;
    sc.bottom = -1.6;
    sc.near = 0.5;
    sc.far = 15;
    this.scene.add(this.sun, this.sun.target, new HemisphereLight(0xe6eef8, 0x5a5448, 0.9));

    const floor = new Mesh(new CircleGeometry(1.4, 48), new MeshStandardMaterial({ color: 0x3d434c, roughness: 1 }));
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    this.seat = new Mesh(new BoxGeometry(0.42, SEAT_HEIGHT, 0.42), new MeshStandardMaterial({ color: 0x59606b, roughness: 0.9 }));
    this.seat.position.set(0, SEAT_HEIGHT / 2, -0.06);
    this.seat.castShadow = true;
    this.seat.receiveShadow = true;
    this.seat.visible = false;
    this.scene.add(floor, this.seat, this.root);
  }

  // ------------------------------------------------------------ figures

  /** Build a figure if it is not built yet; resolves to its key, for activate(). */
  load(f: PreviewFigure): Promise<string> {
    const key = previewKey(f, this.catalog);
    if (this.figures.has(key)) {
      return Promise.resolve(key);
    }
    const pending = this.loading.get(key);
    if (pending !== undefined) {
      return pending;
    }
    const p = (async (): Promise<string> => {
      const material = figureMaterial('smooth', false);
      const inst = await this.catalog.instantiate(f.model, f.body, material);
      const rig = new Rig(inst.object, inst.map, f.body.height);
      rig.root.traverse((o) => {
        const sm = o as SkinnedMesh;
        if (sm.isSkinnedMesh === true) {
          sm.customDepthMaterial = figureDepthMaterial();
          sm.castShadow = true;
        }
      });
      rig.root.visible = false;
      this.root.add(rig.root);
      this.figures.set(key, { rig, material, used: ++this.useCounter });
      this.evict();
      return key;
    })();
    this.loading.set(key, p);
    void p.finally(() => this.loading.delete(key));
    return p;
  }

  /** Show a built figure; posing and drawing then apply to it. Returns false if it is not built. */
  activate(key: string): boolean {
    const b = this.figures.get(key);
    if (b === undefined) {
      return false;
    }
    b.used = ++this.useCounter;
    if (key !== this.active) {
      const old = this.figures.get(this.active);
      if (old !== undefined) {
        old.rig.root.visible = false;
      }
      b.rig.root.visible = true;
      this.active = key;
      this.posedKey = '';
    }
    return true;
  }

  /** Keep a figure built while others come and go (the one a preview shows). */
  pin(key: string): void {
    this.pinned = key;
  }

  private evict(): void {
    while (this.figures.size > MAX_FIGURES) {
      let worst: string | null = null;
      let oldest = Infinity;
      for (const [k, b] of this.figures) {
        if (k !== this.pinned && k !== this.active && b.used < oldest) {
          oldest = b.used;
          worst = k;
        }
      }
      if (worst === null) {
        return;
      }
      const b = this.figures.get(worst);
      this.figures.delete(worst);
      if (b !== undefined) {
        this.root.remove(b.rig.root);
        b.rig.root.traverse((o) => {
          const m = o as SkinnedMesh;
          if (m.isSkinnedMesh === true) {
            m.geometry.dispose();
            m.skeleton.dispose();
          }
        });
        b.material.dispose();
      }
    }
  }

  /** Load and show the default mannequin (the pose builder's figure). */
  ready(): Promise<void> {
    if (this.defaultLoad === null) {
      const model = this.catalog.ids.includes('human') ? 'human' : this.catalog.ids[0];
      if (model === undefined) {
        return Promise.reject(new Error('no figure model available for previews'));
      }
      this.defaultLoad = this.load({ model, body: bodyParams({ body: 'adult_male', bodyOverrides: {} }) }).then((key) => {
        this.pin(key);
        this.activate(key);
      });
    }
    return this.defaultLoad;
  }

  get isReady(): boolean {
    return this.active !== '';
  }

  // ------------------------------------------------------------ posing and drawing

  /**
   * Pose the active figure. `key` names the pose and library, so posing the
   * same thing twice is free. Throws if the pose does not evaluate.
   */
  pose(lib: PoseLibrary, expr: PoseExpr, key: string, edits: FigureEdits | null = null): void {
    const rig = this.figures.get(this.active)?.rig;
    const fullKey = `${this.active}#${key}`;
    if (rig === undefined || fullKey === this.posedKey) {
      return;
    }
    const p = composePose(lib, expr);
    // the figure's own edits are the top layer, as in the viewport
    const dofs: Record<string, number> = { ...p.dofs, ...(edits?.joints ?? {}) };
    for (const side of ['left', 'right'] as const) {
      const shape = edits?.hands[side];
      if (shape !== undefined) {
        for (const [k, v] of handShapeChannels(side, shape)) {
          dofs[k] = v;
        }
      }
    }
    const jointKeys = Object.keys(edits?.joints ?? {});
    const reaches: Partial<Record<Effector, ReachTarget>> = {};
    for (const [eff, goal] of Object.entries(p.reaches) as [Effector, { part: string; weight: number }[]][]) {
      const overridden = jointKeys.some((k) => (LIMB_JOINT_PREFIX[eff] ?? []).some((pre) => k.startsWith(pre)));
      if (overridden || goal.length === 0) {
        continue;
      }
      const only = goal.length === 1 && goal[0] !== undefined && goal[0].weight === 1 ? goal[0].part : null;
      reaches[eff] = only !== null ? { point: null, selfPart: only, normal: null } : { point: null, selfPart: null, normal: null, blend: goal };
    }
    for (const [eff, part] of Object.entries(edits?.selfReaches ?? {}) as [Effector, string][]) {
      reaches[eff] = { point: null, selfPart: part, normal: null };
    }
    const input: SolveInput = {
      rig: rig.data,
      dofs,
      reaches,
      look: null,
      ground: p.ground,
      lift: p.lift,
      sit: p.sit,
      supports: p.supports,
      support: { floorY: 0, seatY: p.sit ? SEAT_HEIGHT : null },
    };
    this.root.updateMatrixWorld(true);
    const out = solveOnRig(rig, input);
    this.seat.visible = p.sit;
    this.min.set(Infinity, Infinity, Infinity);
    this.max.set(-Infinity, -Infinity, -Infinity);
    for (const lm of out.landmarks.values()) {
      this.min.min(lm.pos);
      this.max.max(lm.pos);
    }
    if (!Number.isFinite(this.min.x)) {
      this.min.set(-0.3, 0, -0.3);
      this.max.set(0.3, 1.75, 0.3);
    }
    this.min.y = Math.min(this.min.y, 0);
    this.posedKey = fullKey;
  }

  /** Draw the active figure into a canvas, filling its pixel size. */
  draw(target: HTMLCanvasElement, view: PreviewView): void {
    const w = Math.max(1, target.width);
    const hgt = Math.max(1, target.height);
    this.renderer.setSize(w, hgt, false);
    const center = this.min.clone().add(this.max).multiplyScalar(0.5);
    const size = this.max.clone().sub(this.min);
    // fit the figure's box: its height against the vertical field of view,
    // its widest horizontal extent against the horizontal one
    const vHalf = (this.camera.fov * DEG) / 2;
    const aspect = w / hgt;
    const hHalf = Math.atan(Math.tan(vHalf) * aspect);
    const across = Math.max(size.x, size.z);
    const dist = Math.max((size.y / 2 + 0.08) / Math.tan(vHalf), (across / 2 + 0.12) / Math.tan(hHalf), 1.2) * 1.12 / Math.max(0.3, view.zoom) + across / 2;
    const yaw = view.yaw * DEG;
    const pitch = view.pitch * DEG;
    this.camera.aspect = aspect;
    this.camera.position.set(
      center.x + Math.sin(yaw) * Math.cos(pitch) * dist,
      center.y + Math.sin(pitch) * dist,
      center.z + Math.cos(yaw) * Math.cos(pitch) * dist,
    );
    this.camera.lookAt(center);
    this.camera.updateProjectionMatrix();
    this.sun.target.position.copy(center).setY(0);
    this.renderer.render(this.scene, this.camera);
    const ctx = target.getContext('2d');
    if (ctx !== null) {
      ctx.drawImage(this.renderer.domElement, 0, 0, w, hgt);
    }
  }

  /** A JPEG data URL of the active figure in a pose, `w` x `h` pixels, from the default view. */
  thumbnail(lib: PoseLibrary, expr: PoseExpr, key: string, w: number, h: number, edits: FigureEdits | null = null): string {
    this.pose(lib, expr, key, edits);
    this.work.width = w;
    this.work.height = h;
    this.draw(this.work, DEFAULT_VIEW);
    return this.work.toDataURL('image/jpeg', 0.86);
  }
}
