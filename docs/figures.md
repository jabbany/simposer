# Figures and models

## The human figure

The default model, `human`, is built from MakeHuman data: the base mesh, its
morph targets, and the skeleton and skin weights of the "game engine" rig from
MPFB2, MakeHuman's plugin for Blender. MakeHuman is an established
open-source human figure system, and these assets are CC0. The model name
`mannequin` is accepted as another name for it, for compatibility with older
saved scenes.

Two scripts prepare the data:

```
node tools/fetch-makehuman.mjs    # CC0 source data into vendor/ (git-ignored)
node tools/build-makehuman.mjs    # writes public/models/makehuman/kit.json and kit.bin
```

The build script packs the data into a compact kit of about 6 MB. It
averages MakeHuman's three ethnic base shapes into a neutral one and stores
the morph targets quantized and sparse. The kit is CC0 and can be committed, so the scripts only need to run
again when `build-makehuman.mjs` changes.

`src/rig/makehuman.ts` builds a figure from the kit and a set of body
parameters:

- `femininity` (0 male, 1 female) sets gender, and `age` (years) blends the
  baby, child, young and old shapes;
- `build` sets weight (about 0.65 slim to 1.35 heavy) and `muscle` sets
  muscle (about 0.6 to 1.4); values beyond these change nothing more;
- the ratio of the `bust` and `hip` circumferences (cm) sets cup size, faded
  out below puberty;
- `height` (meters) comes from scaling the rig;
- `heads` and `leg_length` deform the figure toward anime and chibi
  proportions. `heads` is the height in head lengths, and 0 keeps the natural
  proportion. `leg_length` scales the legs, and 1 keeps them natural.

After morphing, the joints are recomputed from the mesh, so the skeleton
always fits the body. The figure keeps only the vertices that are rendered;
MakeHuman's hidden auxiliary meshes are dropped, since they would distort the
figure's measured height. `waist` is part of the body parameters but not used
yet; MakeHuman's waist measurement targets would add it.

The human figure also carries the half-joint helper bones described in
[posing-and-contact.md](posing-and-contact.md).

## Body presets

Fourteen presets set all the parameters at once: `adult_male`,
`adult_female`, `teen_male`, `teen_female`, `child`, `athletic_male`,
`athletic_female`, `heavy_male`, `heavy_female`, `elderly`, `elderly_female`,
`anime_female`, `anime_male` and `chibi`. Any parameter can be changed on top
of a preset, with a slider in the Figure window (whose library previews
every preset and applies it with Replace) or a command such as
`body amy age 40`. A crowd picks each member's preset from a built-in mix of
adult, heavy, elderly, athletic and teen bodies unless the command lists its
own (`add_crowd people bodies adult_female,child`), and varies each member's
height by up to 5% either way.

## Other models

Rigged models are listed in `public/models/manifest.json`, each with a label,
a description, the body preset whose height it takes, a group (the heading
the figure library shows it under) and its title, author, licence and source
URL where known (the prototype-only models carry a `source` note instead).
The figure library and the Settings window show the credits. Rigged models follow only the height parameter: the
rig is scaled to the body preset's height (or a `height` override).

The app draws every figure with its own materials, so the shipped files carry
no textures: `tools/strip_glb_textures.py` removed them (and unused
animations) from the glTF and VRM files, and FBX files have their texture
requests answered with a blank image. Formats: `.glb`, `.vrm` (binary glTF
with avatar data) and `.fbx`.

| Group | Models | Source and licence |
| --- | --- | --- |
| Realistic people (Rocketbox) | 25 avatars: everyday outfits (skirt, jeans, curly hair, hoodie, scarf), traditional dress (abaya, kurta, thobe), 4 children, and professions (business suits, a heavyset office worker, chef, construction worker, firefighter, nurse, doctor, soldier, police officer, pilot, athletes) | [Microsoft Rocketbox Avatar Library](https://github.com/microsoft/Microsoft-Rocketbox), MIT licence (copy in `public/models/rocketbox/LICENSE.md`). 3ds Max Biped skeleton, about 7-9k triangles |
| Realistic, Mixamo rig | `bald_man`, `basic_female` | EmoPreben on OpenGameArt ([bald man](https://opengameart.org/content/bald-man-rigged), [basic female](https://opengameart.org/content/basic-female-0)), CC0 |
| Mannequins | `mannequiny` | [Mannequiny](https://opengameart.org/content/mannequiny-the-open-3d-mannequin) by GDQuest, Luciano Munoz and contributors, CC-BY 4.0 |
| Anime (VRoid) | `anime_girl` (Sendagaya Shino), `anime_boy` (Sakurada Fumiriya) | VRoid Project (pixiv) sample models, via [OpenGameArt](https://opengameart.org/content/vroid-studio-cc0-models). Not a Creative Commons licence: the licence embedded in the files is VRoid Hub's, with every permission granted (redistribution, modification and commercial use allowed, credit not required) |
| Low-poly (Quaternius) | `lowpoly_businessman`, `lowpoly_woman`, `lowpoly_king` | Quaternius on [Poly Pizza](https://poly.pizza), CC0 |
| Prototype only (Mixamo) | `xbot`, `michelle`, `soldier` | three.js examples, Mixamo-derived. Mixamo's terms do not allow redistributing its raw files; they should be replaced before a wider release, along with the example scenes that use them (`src/app/examples.ts`: the running crowd, the cafe, the models-and-poses sampler) |

Long garments (abaya, thobe, kurta, apron, long dresses, skirts, coat tails)
are moved onto skirt bones when a model is loaded, so they hang and swing as
one piece instead of tearing between the legs (see "Loose garments" in
[posing-and-contact.md](posing-and-contact.md)). Known limits: without
collision a skirt does not part for a knee, and the Rocketbox adults share a
similar build, so heavy and thin bodies come from the human figure's
presets.

Any humanoid `.glb`, `.vrm` or `.fbx` can also be dropped onto the app, or
imported from the figure library in the Figure window (see
[interface.md](interface.md#figure-window)); it is kept in IndexedDB and can
be removed there. Either way the bone mapper (`src/rig/boneMap.ts`) has to
recognize the skeleton: it knows Mixamo, Unreal / Quaternius, VRoid (VRM),
Blender / Rigify and 3ds Max Biped names, including Blender's `.l` / `.r`
suffixes after three.js drops the dot, and a manifest entry can add a
`boneMap` for anything else (see [posing-and-contact.md](posing-and-contact.md)).

### Candidates on Sketchfab

These looked good when the models above were chosen (2026-12-02), but
Sketchfab needs a (free) login to download, so they are not shipped. Each can
be downloaded as glTF/GLB and dropped onto the app. Licences were read from
Sketchfab's public API; skeleton names are the authors' claims, unverified.
The page is `https://sketchfab.com/3d-models/<id>`.

| Model | Author | Licence | Id | Notes |
| --- | --- | --- | --- | --- |
| Eric, Carla, Claudia (rigged), Nathan, Sophia (animated) | Renderpeople | CC-BY | a46bc9f67aaa415bb4f3241eef900e7f, acf520f450d14dd799f98a6fede3edf5, c659bd0accab47c6bbe390cf822a2b92, 143a2b1ea5eb4385ae90a73657aca3bc, dc448c3be0e74f96a55fb475a13433cf | photoscanned people in business and casual clothes, about 20k triangles, Renderpeople's own rig |
| Police Man from the U.S.A. | ustoopia | CC-BY | c6d330c59f6c41eea41c71e00e39334b | overweight older officer, Mixamo rig |
| Old fat man character full rig | David Glynch | CC-BY | d4138985fb2f4a7e8751ca744eac49ea | heavy elderly man |
| OldMan Ernest | grs | CC-BY-SA | 68e22cd993f044e491864ede8416a816 | realistic elderly man, Rigify; a modified copy must stay CC-BY-SA |
| Wooden Mannequin (Lay Figure) | James Wright | CC-BY | f119f296833e4d4d9a8fc24dfc0533d6 | classic artist's wooden figure |
| Mannequin: Anatomy Aid | Rob Allen | CC-BY | 2f67c4384e7f4a5b86d84ae9199b7d3b | low-poly mannequin with body-type morphs |
| Medieval Knight, Hussar | Andy Woodhead | CC-BY | 1c7a83c0832a4ab28d9f1a46d282fcf9, aa5a353357974d2dbd4b18d34ec9a7bc | plate armour, Napoleonic uniform; Unreal skeleton |
| Stylized Grandma | BartekHere | CC-BY | afc669e0ab3b4fe496d53d7bd3bd7f68 | stylized elderly woman |
| Nurse Surgical Rigged | bachelorgkv | CC-BY | 0abc982946cf445fa6c0b68a20e1514f | scrubs, mask and gloves |
| Free Pack - Chibi Base Mesh | PolyOne | CC-BY | fed4fb329f224f1594f631eae8d2626b | chibi base, 2k triangles |

Also considered and left out: 100Avatars (no licence file; asks not to be
sold unmodified), KayKit Adventurers (CC0, but its chibi figures are rigid
parts with props that the rig does not scale well), Kenney's blocky
characters, and Sketchfab uploads made with Character Creator, DAZ or Adobe
Fuse, whose tools' terms may conflict with the CC label.

MakeHuman was chosen as the base figure over these options, looked at on
2026-11-19:

- **Quaternius Universal Base Characters**: the Quaternius Asset License v1.0
  forbids redistributing the files on their own, and they are only available
  through an itch.io checkout.
- **Blender Studio Human Base Meshes**: CC0, but not rigged, and exporting
  them needs Blender.
- **NAVER Anny**: based on MakeHuman, under Apache and CC0 terms. A good
  future option for more body controls, but it is Python-only and has no glTF
  export.
