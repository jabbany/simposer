# Interface

The picture is what the user came for, so the interface stays out of it. The
HUD (heads-up display: the interface drawn over the picture, in
`src/ui/hud.ts`) borrows from third-person games: the mouse looks
around, the keyboard walks the camera, and panels appear only when the user
stops to interact.

## Look mode

A click on empty scene, or the Look button, enters look mode. The mouse is
captured and no interface is shown. Name tags, the framing
guides and the selection tint are hidden, so figures show their true shading. A small aim dot
and the name of the figure under it appear while the mouse moves, then fade.

- The mouse looks around. `W`, `A`, `S`, `D` walk; `Q` and `E` go down and up;
  `Shift` is faster.
- The arrow keys make slow, precise moves, and `Alt` with the arrows turns
  precisely.
- The wheel zooms the lens; `Alt` with the wheel dollies.
- A click selects the figure under the aim dot, and `P` takes a snapshot.
- A right click selects the figure or body part under the aim dot and opens
  the Figure window.

## Interact mode

The app starts here. `Esc`, `Enter` (to type in the chat) or a window hotkey
switch to it, and holding `Ctrl` frees the mouse for as long as it is held.
The interface is made of panels (`src/ui/panels.ts`). By default they sit at
the edges, so nothing covers the middle of the picture:

- the selected figure, top left;
- the toolbar, top centre: Snapshot, Look, a button for each window, Panels
  and Help;
- the camera rig diagram, top right;
- the chat, bottom left, showing the last two exchanges, with Undo, Redo and
  History buttons (History shows every exchange);
- the action bar at the bottom: the quick pose keys `1` to `9` pose the
  selected figure (Stand, Walk, Run, Sit, Crouch, Kneel, Point, Wave and Arms
  crossed until changed; see [Quick pose keys](#quick-pose-keys)), `L` opens
  the pose builder, `N` adds a figure, `G` moves it, `F` frames it and `Del`
  removes it. While moving, the figure follows the aim, the wheel turns it, a
  click or `G` drops it and `Esc` cancels.

A click on a figure selects it, and `Tab` / `Shift+Tab` select the next or
previous figure; `Del` or `Backspace` removes the selected one. Dragging with
the right mouse button looks around without leaving interact mode. `Esc`
closes the help, the Panels menu or the front window, in that order, and with
nothing open deselects the figure. A click on empty scene, or the Look button,
returns to look mode. Letting go of `Ctrl` while the cursor is over a panel
leaves the cursor free, so panels never need a Ctrl-click, which macOS treats
as a right-click.

Five windows open with keys, each on its own: the Figure window (`C`), the
Poses window (`L`, the pose builder), the Camera window (`V`), the Scene
window (`J`), which holds the scene as text, and the Settings window (`O`).
Any number can be open at once; the key, the toolbar button or the window's
Close button shows or hides each, and `Esc` closes the frontmost. `H` shows
the controls, and `Ctrl+Z` and `Ctrl+Shift+Z` undo and redo. On touch
devices, which have no pointer lock, dragging looks around and a tap selects.

The Figure window is described in [Figure window](#figure-window). The
Scene window shows the whole scene as editable text (see
[architecture.md](architecture.md)) and holds the example scenes. An example
that refines another one ("Refine: hand covers face") builds that scene first
when the current scene lacks the figure it refines, as a separate undo step.

## Arranging panels

Every panel can be moved: hold `Alt` (`Option` on a Mac) and drag it. While
`Alt` is held, each box grows a narrow gutter out of its left side, knurled
with the same grey dots as the grip at the left of a window's title bar. The
gutter is added outside the box, so pressing `Alt` never moves the box's
content, and it is itself a handle to drag the box by. A drag never presses
the button or control it started on. Windows also move by their title bar without `Alt`,
and resize by the handle in their lower right corner, which moves only that
corner: the opposite corner stays put, whatever edge the window is anchored
to. Boxes need `Alt`
so that an ordinary click or drag on their controls, such as the camera rig
diagram, never moves them by accident.

A dropped panel is anchored to the nearest edges of the view (or its centre),
so it keeps its place when the browser window is resized; a panel pushed
mostly out of view is pulled back so it can still be grabbed. The Panels menu
(`M`, or the toolbar's Panels button, also in the Settings window) shows or
hides each panel, including the toolbar, and Reset layout puts every panel
back. Places, sizes and which panels are shown are kept in the browser.

## Figure window

The Figure window (`C`, `src/ui/figureWindow.ts`) has a preview of the
selected figure in its current pose at the top left, the figure's editing
controls under it, a figure library on the right, and an action bar along the
bottom. With no figure selected, the preview asks for one and offers the
scene's figures.

The preview turns when dragged and zooms with the wheel (double-click resets
the view). It shows the figure's pose with its own joint angles, hand shapes
and reaches to its own body; reaches to other figures, props or points, and
where it looks, need the scene and are left out.

The controls set the pose and its stride phase, hand shapes, placement, every
joint angle and the body parameters. A joint the user has changed is
highlighted as an override of the pose. The "Recipe and remix" button loads
the figure's pose onto the pose builder's stage. While a slider of the window
is dragged, the preview follows it.

The library shows, each with a rendered preview:

- the figures of the scene, in their current poses;
- every body type of the human figure (adult, teen, child, athletic, heavy,
  elderly, anime, chibi);
- the rigged models, including imported ones, which can be removed;
- an area to import a custom figure: a rigged humanoid `.glb`, `.vrm` or `.fbx` (dropped there
  or anywhere on the page, or chosen from a file), kept in the browser.

Clicking an entry chooses it and shows it in the preview: a body type or
model is shown in the selected figure's pose, as it would look after
replacing it. Resting the pointer on an entry previews it for a moment. The
action bar then offers what the entry can do:

- a figure of the scene: Load figure (it becomes the selected figure; a
  double-click does the same);
- a body type or model, with a figure selected: Replace figure, which gives
  the selected figure that body type or model and keeps its pose, place and
  edits (a body type also replaces the figure's body adjustments; a rigged
  model follows only the height), and Add as new figure, which adds one a
  step to the selected figure's right;
- a body type or model, with no figure selected: Add as new figure, where the
  camera looks.

Each action is a DSL command, so it can be undone. The previews come from a
second offscreen renderer (`src/render/poseRenderer.ts`), which keeps a few
figures built at once.

## Pose builder

The Poses window (`L`, `src/ui/poseGallery.ts`) is a large window in three
columns.

**Library**, on the left: every pose recipe as a card with a rendered
preview. My poses come first, then the scene's own poses, then the whole
poses grouped as in the default library (standing, moving, low, sitting and
lying, built from other poses), then the building blocks grouped by the body
region they set (feet, legs, arms, ...). Tabs show all, whole poses, parts,
mine or the scene's, and a filter narrows by name or description. The quick
keys sit above the library, and the import and export buttons below it.

**Stage**, in the middle: a preview of the pose being built, which turns when
dragged and zooms with the wheel (double-click resets the view). Below it are
the pose's parts:

- the base pose and its parameters (sliders for numbers, lists for slots,
  sides and hand shapes) and a mirror switch;
- the sub-poses laid on: each takes one body region from another pose;
- a blend toward another pose;
- the result as one pose expression, in an editable field
  (`layer(walk(phase = 0.3, feet = tiptoe_feet), only(wave, arms))`, see
  [pose-system.md](pose-system.md)).

Double-clicking a card, or dragging it onto the stage, uses it: a whole pose
becomes the base (what is laid on stays), and a part goes into a matching
slot of the base or, if there is none, is laid onto its own region. While the
pointer rests on a card, the stage shows the result before anything changes.
The inspector's Take buttons lay one region of a whole pose on (its arms, its
legs, ...), also previewed on hover.

The result can be applied to the selected figure, put on a quick key (from a
list, or by dragging the "drag to a key" chip), or saved under a new name.
Saved poses go to my poses (below) unless "only in this scene" is checked, in
which case they become `define pose` lines of the scene. A pose saved from a
base with a phase keeps a `phase` parameter, so its stride slider still
works.

**Inspector**, on the right: how the selected card's pose is built. Each line
of its recipe is shown with the parameters filled in and tagged with the parts
of the body it sets (`left leg`, `arms`, `feet`); slot lines show the pose
that fills the slot. Every pose name links to its own recipe, with a path at
the top to go back; atoms and combinators show their description on hover.
Below are the recipes that use it, its text, and Edit recipe, which saves a
changed recipe to my poses or to the scene, where it replaces the library
version. A scene pose can be moved to my poses; a pose of mine or of the
scene can be removed.

The previews are rendered by a second, offscreen three.js renderer
(`src/render/poseRenderer.ts`) with its own mannequin, a few at a time
between frames, and kept until the library changes.

## My poses

My poses is the user's own pose library: definitions kept in the browser
(`localStorage`, `src/app/personalPoses.ts`) and available in every scene,
between the default library and the scene's own definitions. A pose of mine
can be used like any other: in the chat (`pose amy cheer_walk`), on a quick
key, or by the language model, whose prompt lists it.

Pose files are text made of `define pose` blocks, as in the scene script.
The library column can import a file into my poses (definitions that do not
work are reported and left out; same-named poses are replaced), and export
my poses, the scene's poses, or every recipe.

A scene that uses poses of mine carries copies of their definitions in its
text, so an exported scene works for someone who does not have them (see
[architecture.md](architecture.md#scene-document-and-scene-dsl)). Removing a
pose from my poses while the open scene uses it first copies it into the
scene.

## Quick pose keys

Each of the keys `1` to `9` holds a label and a pose expression. They are set
above the pose builder's library: drag a card onto a key (there or on the
action bar; keys can also be dragged onto each other), put the stage's pose
on a key, or click a key and type a label and expression ("Use the stage
pose" copies the pose being built). An empty key shows `+`; pressing or
clicking it opens the key editor. "Reset all keys to defaults" brings back
the original nine.

The keys are kept in the browser (`localStorage`), not in the scene, so they
follow the user from scene to scene. A remix is stored as its expression and
works in any scene, and so does a key that names a pose of mine; a key that
names a pose defined only in one scene is shown in red, and does nothing, in
scenes that do not define it.

## Camera rig diagram

The camera panel is modeled on the camera diagrams of CAD and set-design tools
(`src/ui/cameraRig.ts`):

- **Top view**: figures with ticks showing their facing, props, the camera,
  the horizontal cone of the framed picture, the focus plane, the band in
  focus, and the distance to the subject.
- **Side view**, along the view direction: the ground, camera height and tilt,
  the vertical view cone, the horizon line at eye level, and figure silhouettes
  at their true height and distance.
- **Readouts**: lens, field of view, aperture, height, tilt, roll, distance to
  the subject, focus distance, and the range in focus (computed for a
  full-frame sensor). A plain-language shot name such as "High angle, medium
  shot of runner" or "Worm's-eye view" sits above them.

The diagram is also a control. Dragging the camera in the top view moves it,
and dragging anywhere else there aims it. Dragging the camera in the side view
changes its height, and dragging elsewhere tilts it. The wheel changes the
lens.

An optional horizon line on the picture marks the camera's eye level. It shows
while panels are visible, always, or never, as set in the Camera window. The
Camera window also sets focal length (for a 36 x 24 mm sensor), aperture and
blur, focus, roll, and the framing guides: a frame of a chosen aspect ratio
with lines at thirds. A snapshot (`P`) saves the framed region as a PNG
file named after the scene title and the time. Every camera change is recorded as a `camera` command, so it
can be undone.

The Camera window's "Light and look" section sets the sun's direction,
height and strength, the fill light, the shading style (smooth, flat or toon)
and the ground. These are recorded as `light`, `style` and `ground` commands.
