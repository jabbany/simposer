"""Strip textures from a binary glTF / VRM file and repack its buffer.

Usage: python3 -I strip_glb_textures.py IN.glb OUT.glb [--drop-animations]

--drop-animations also removes the file's animations (the app does not use them).

Removes images, textures and samplers, every texture reference in materials
(including the VRM 0.x MToon texture properties and the VRM thumbnail), then
drops buffer views nothing references any more and repacks the binary chunk.
Geometry, skins, morph targets and node names are kept as they are.
"""

import json
import struct
import sys

MATERIAL_TEXTURE_KEYS = ('normalTexture', 'occlusionTexture', 'emissiveTexture')
PBR_TEXTURE_KEYS = ('baseColorTexture', 'metallicRoughnessTexture')


def read_glb(path):
    with open(path, 'rb') as fh:
        data = fh.read()
    magic, version, length = struct.unpack_from('<4sII', data, 0)
    if magic != b'glTF' or version != 2:
        raise ValueError(f'{path}: not a binary glTF 2.0 file')
    offset = 12
    doc = None
    binary = b''
    while offset < length:
        chunk_len, chunk_type = struct.unpack_from('<II', data, offset)
        chunk = data[offset + 8: offset + 8 + chunk_len]
        if chunk_type == 0x4E4F534A:  # JSON
            doc = json.loads(chunk.decode('utf-8'))
        elif chunk_type == 0x004E4942:  # BIN
            binary = chunk
        offset += 8 + chunk_len
    if doc is None:
        raise ValueError(f'{path}: no JSON chunk')
    return doc, binary


def strip_textures(doc):
    doc.pop('images', None)
    doc.pop('textures', None)
    doc.pop('samplers', None)
    for mat in doc.get('materials', []):
        for key in MATERIAL_TEXTURE_KEYS:
            mat.pop(key, None)
        pbr = mat.get('pbrMetallicRoughness', {})
        for key in PBR_TEXTURE_KEYS:
            pbr.pop(key, None)
        exts = mat.get('extensions', {})
        exts.pop('KHR_materials_pbrSpecularGlossiness', None)
    vrm = doc.get('extensions', {}).get('VRM')
    if vrm is not None:
        for prop in vrm.get('materialProperties', []):
            prop['textureProperties'] = {}
        meta = vrm.get('meta', {})
        meta.pop('texture', None)


def used_buffer_views(doc):
    used = set()
    for acc in doc.get('accessors', []):
        if 'bufferView' in acc:
            used.add(acc['bufferView'])
        sparse = acc.get('sparse')
        if sparse is not None:
            used.add(sparse['indices']['bufferView'])
            used.add(sparse['values']['bufferView'])
    return used


def repack(doc, binary):
    views = doc.get('bufferViews', [])
    used = sorted(used_buffer_views(doc))
    remap = {}
    out = bytearray()
    new_views = []
    for old in used:
        view = dict(views[old])
        start = view.get('byteOffset', 0)
        chunk = binary[start: start + view['byteLength']]
        while len(out) % 4 != 0:
            out.append(0)
        view['byteOffset'] = len(out)
        view['buffer'] = 0
        out.extend(chunk)
        remap[old] = len(new_views)
        new_views.append(view)
    while len(out) % 4 != 0:
        out.append(0)
    for acc in doc.get('accessors', []):
        if 'bufferView' in acc:
            acc['bufferView'] = remap[acc['bufferView']]
        sparse = acc.get('sparse')
        if sparse is not None:
            sparse['indices']['bufferView'] = remap[sparse['indices']['bufferView']]
            sparse['values']['bufferView'] = remap[sparse['values']['bufferView']]
    doc['bufferViews'] = new_views
    doc['buffers'] = [{'byteLength': len(out)}]
    return bytes(out)


def write_glb(path, doc, binary):
    js = json.dumps(doc, separators=(',', ':'), ensure_ascii=False).encode('utf-8')
    while len(js) % 4 != 0:
        js += b' '
    total = 12 + 8 + len(js) + 8 + len(binary)
    with open(path, 'wb') as fh:
        fh.write(struct.pack('<4sII', b'glTF', 2, total))
        fh.write(struct.pack('<II', len(js), 0x4E4F534A))
        fh.write(js)
        fh.write(struct.pack('<II', len(binary), 0x004E4942))
        fh.write(binary)


def drop_animations(doc):
    """Remove animations; their accessors stay but no longer pin buffer views."""
    anim_accessors = set()
    for anim in doc.get('animations', []):
        for sampler in anim.get('samplers', []):
            anim_accessors.add(sampler['input'])
            anim_accessors.add(sampler['output'])
    doc.pop('animations', None)
    # accessors are referenced by index elsewhere, so keep them but detach the
    # animation-only ones from their buffer views (an accessor without a
    # bufferView reads as zeros, and nothing reads these any more)
    for i in anim_accessors:
        acc = doc['accessors'][i]
        acc.pop('bufferView', None)
        acc.pop('byteOffset', None)
        acc.pop('min', None)
        acc.pop('max', None)


def main():
    args = [a for a in sys.argv[1:] if not a.startswith('--')]
    flags = [a for a in sys.argv[1:] if a.startswith('--')]
    if len(args) != 2:
        print(__doc__)
        sys.exit(2)
    doc, binary = read_glb(args[0])
    strip_textures(doc)
    if '--drop-animations' in flags:
        drop_animations(doc)
    packed = repack(doc, binary)
    write_glb(args[1], doc, packed)
    print(f'{args[0]}: {len(binary)} -> {len(packed)} bytes of binary data')


if __name__ == '__main__':
    main()
