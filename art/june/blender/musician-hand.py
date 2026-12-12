"""Build the shared musician hand. Run from the root with Blender 4 in background mode.

blender -b --python-exit-code 1 -P art/june/blender/musician-hand.py

Author in player axes (+X along fingers, +Y toward thumb, +Z out of palm).
Use a single continuous cage from wrist to fingertips, plus short inset nails.
"""

from math import cos, sin, pi
from pathlib import Path

import bpy
from mathutils import Vector

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
vertices, faces, weights, colors = [], [], [], []
bones = {}
skin = "A55B3E"
nail = "264855"


def xyz(x, y, z):
    return Vector((x, -z, y))


def point(co, weight, color=skin):
    vertices.append(xyz(*co))
    weights.append(weight.copy())
    colors.append(color)
    return len(vertices) - 1


def bridge(a, b):
    assert len(a) == len(b)
    for i in range(len(a)):
        faces.append((a[i - 1], a[i], b[i], b[i - 1]))


def blend(old, new, t):
    return {old: 1 - t, new: t}


# Four knuckles on a shallow arc. The little finger sits lower and farther
# into the palm. All lengths are joint-to-joint, ending at the tip pad.
digits = [
    ("Little", 0.027, -0.109, -0.033, 0.031, (0.097, 0.065, 0.054)),
    ("Ring", 0.052, -0.042, -0.048, 0.036, (0.115, 0.078, 0.060)),
    ("Middle", 0.061, 0.032, -0.054, 0.038, (0.125, 0.086, 0.065)),
    ("Index", 0.054, 0.109, -0.052, 0.036, (0.119, 0.083, 0.059)),
]
bones["Palm"] = ((-0.155, -0.04, -0.05), (0.018, 0, -0.05), None)
palm = {"Palm": 1}
rows = []
for x, cy, width, z, depth in [
    (-0.177, -0.062, 0.048, -0.052, 0.037),
    (-0.147, -0.057, 0.094, -0.05, 0.068),
    (-0.108, -0.036, 0.119, -0.05, 0.075),
    (-0.065, -0.019, 0.136, -0.049, 0.071),
    (-0.013, -0.007, 0.145, -0.05, 0.063),
    (0.02, -0.003, 0.146, -0.05, 0.055),
    (0.055, 0, 0.146, -0.05, 0.046),
]:
    row = []
    for surface in [-1, 1]:
        line = []
        for j in range(9):
            t = (j - 4) / 4
            end = digits[min(j // 2, 3)]
            other = digits[max(0, (j - 1) // 2)]
            arch = (end[1] + other[1]) / 2 - 0.055
            cup = (end[3] + other[3]) / 2 + 0.05
            fade = max(0, (x + 0.08) / 0.135)
            line.append(
                point(
                    (
                        x + arch * fade,
                        cy + width * t,
                        z + cup * fade + surface * depth * (1 - 0.48 * t**4),
                    ),
                    palm,
                )
            )
        row.append(line)
    rows.append(row)

back, inside = rows[-1]
web = []
for j in range(0, 9, 2):
    mid = (vertices[back[j]] + vertices[inside[j]]) / 2
    web.append(point((mid.x, mid.z, -mid.y), palm))

for i, (a, b) in enumerate(zip(rows, rows[1:])):
    for surface in range(2):
        for j in range(8):
            faces.append((a[surface][j], a[surface][j + 1], b[surface][j + 1], b[surface][j]))
    for j in (0, 8):
        if j == 8 and i in (1, 2, 3):
            continue  # thumb socket
        # Join the outer edges of the palm to the index and pinky sockets.
        edge = (web[j // 2],) if b is rows[-1] else ()
        faces.append((a[0][j], a[1][j], b[1][j], *edge, b[0][j]))
for j in range(8):
    faces.append((rows[0][0][j], rows[0][1][j], rows[0][1][j + 1], rows[0][0][j + 1]))


def nail_plate(center, length, width, height, joint, thumb):
    # Shallow domed plate following the distal phalanx.
    last = None
    for size, h in [(0.92, -0.006), (1, 0.001), (0.97, 0.003), (0.70, 0.005), (0.22, 0.006)]:
        ring = []
        for i in range(12):
            a = 2 * pi * i / 12
            u, v = length * size * cos(a), width * size * sin(a)
            d = height + h - 0.004 * (v / width) ** 2
            delta = (-d, u, v) if thumb else (u, v, -d)
            ring.append(point(tuple(x + y for x, y in zip(center, delta)), {joint: 1}, nail))
        if last:
            bridge(last, ring)
        else:
            faces.append(ring)
        last = ring
    faces.append(last)


def digit(name, base, radius, lengths, socket, thumb=False):
    def pos(s, a=0, b=0):
        x, y, z = base
        return (x + a, y + s, z + b) if thumb else (x + s, y + a, z + b)

    previous = socket
    parent = "Palm"
    offset = 0
    for j, length in enumerate(lengths):
        joint = name + str(j + 1)
        bones[joint] = (pos(offset), pos(offset + length), parent)
        # Support loops either side of the joint, blended at the crease.
        sections = [(0.19, 1.07, 0.80), (0.43, 1, 1), (0.64, 0.98, 1)]
        if j < 2:
            sections.extend([(0.82, 1, 0.80), (1, 1.11, 0.5)])
        else:
            sections.extend([(0.80, 0.845, 1), (0.96, 0.51, 1), (1, 0.18, 1)])
        for t, thickness, influence in sections:
            r = radius * thickness * (1 - 0.064 * j)
            w = (
                blend(parent, joint, influence)
                if t < 0.5
                else (blend(name + str(j + 2), joint, influence) if j < 2 else {joint: 1})
            )
            ring = []
            for k in range(8):
                a = (k - 3) * pi / 4
                ring.append(point(pos(offset + t * length, r * cos(a), r * sin(a)), w))
            bridge(previous, ring)
            previous = ring
        offset += length
        parent = joint
    faces.append(previous)
    nail_plate(
        pos(offset - 0.51 * lengths[-1]),
        lengths[-1] * 0.36,
        radius * 0.56,
        radius * 0.75,
        parent,
        thumb,
    )


for i, (name, x, y, z, r, lengths) in enumerate(digits):
    j = 2 * i
    socket = back[j : j + 3] + [web[i + 1]] + inside[j : j + 3][::-1] + [web[i]]
    for k in socket:
        weights[k]["Palm"] = 0.60
        finger = name + "1"
        weights[k][finger] = 0.40
    digit(name, (x, y, z), r, lengths, socket)
# The two fingers bordering each web share its skinning influence.
for line in (back, inside):
    for k in line[2:8:2]:
        for name in weights[k]:
            if name != "Palm":
                weights[k][name] = 0.20
for k in web[1:-1]:
    weights[k]["Palm"] = 0.20

socket = [rows[i][0][8] for i in range(1, 5)] + [rows[i][1][8] for i in range(4, 0, -1)]
for i, k in enumerate(socket):
    a = (i - 3) * pi / 4
    vertices[k] = xyz(-0.078 + 0.068 * cos(a), 0.096 + 0.016 * cos(a), -0.042 + 0.053 * sin(a))
    weights[k] = blend("Palm", "Thumb1", 0.36)
digit("Thumb", (-0.078, 0.095, -0.042), 0.043, (0.070, 0.059, 0.059), socket, True)

mesh = bpy.data.meshes.new("Musician hand")
mesh.from_pydata(vertices, [], faces)
mesh.update()
assert not mesh.validate()
hand = bpy.data.objects.new("Hand", mesh)
scene.collection.objects.link(hand)
attribute = mesh.color_attributes.new("Color", "BYTE_COLOR", "POINT")
for v, c in zip(attribute.data, colors):
    v.color_srgb = tuple(int(c[i : i + 2], 16) / 255 for i in (0, 2, 4)) + (1,)
bpy.context.view_layer.objects.active = hand
hand.select_set(True)
bpy.ops.object.mode_set(mode="EDIT")
bpy.ops.mesh.select_all(action="SELECT")
bpy.ops.mesh.normals_make_consistent(inside=False)
bpy.ops.object.mode_set(mode="OBJECT")
bpy.ops.object.shade_smooth()
groups = {n: hand.vertex_groups.new(name=n) for n in bones}
for i, w in enumerate(weights):
    assert abs(sum(w.values()) - 1) < 1e-6
    for n, f in w.items():
        if f > 0:
            groups[n].add([i], f, "REPLACE")
sub = hand.modifiers.new("Round knuckles", "SUBSURF")
sub.levels = sub.render_levels = 1
bpy.ops.object.modifier_apply(modifier=sub.name)

armature = bpy.data.armatures.new("Musician")
rig = bpy.data.objects.new("FingerRig", armature)
scene.collection.objects.link(rig)
bpy.context.view_layer.objects.active = rig
rig.select_set(True)
bpy.ops.object.mode_set(mode="EDIT")
for name, (base, end, parent) in bones.items():
    bone = armature.edit_bones.new(name)
    bone.head = xyz(*base)
    bone.tail = xyz(*end)
    bone.align_roll(xyz(0, 0, 1))
    if parent:
        bone.parent = armature.edit_bones[parent]
        bone.use_connect = parent != "Palm"
bpy.ops.object.mode_set(mode="OBJECT")
hand.parent = rig
hand.modifiers.new("Fingers", "ARMATURE").object = rig
rig.show_in_front = True
armature.display_type = "STICK"
for area in bpy.context.screen.areas:
    if area.type == "VIEW_3D":
        space = area.spaces.active
        space.region_3d.view_distance = 0.85
        space.shading.color_type = "VERTEX"
        space.overlay.show_overlays = False
bpy.context.preferences.filepaths.save_version = 0
bpy.ops.wm.save_as_mainfile(
    filepath=str(Path("art/june/blender/musician-hand.blend").resolve()), compress=True
)
bpy.ops.export_scene.gltf(
    filepath=str(Path("web/src/ui/art/musician-hand.glb").resolve()),
    export_format="GLB",
    export_animations=False,
    export_colors=True,
)
