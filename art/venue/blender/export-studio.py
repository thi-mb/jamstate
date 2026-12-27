"""Export Side B from the editable Blender scene. Run from the project root.

blender -b art/venue/blender/side-b.blend --python-exit-code 1 -P art/venue/blender/export-studio.py
npx --yes @gltf-transform/cli@4.5.1 meshopt art/venue/blender/side-b.glb web/src/ui/art/side-b.glb --level medium

The Blender file stays in prop-sized pieces. Bake short-range occlusion
into their vertex colors and batch static geometry by surface for WebGL.
"""
import math
from collections import defaultdict
from pathlib import Path

import bpy
from mathutils import Vector
from mathutils.bvhtree import BVHTree

animated = {"Cat", "Sleep", "Needle0", "Needle1", "Needle2", "Needle3", "Needle4", "Needle5", "Reel0", "Reel1"}
scene = bpy.context.scene
batches = defaultdict(list)
vertices, polygons = [], []
for obj in list(scene.objects):
    if obj.type != "MESH":
        continue
    part, finish = obj["assembly"], obj["finish"]
    batches[part if part in animated else finish].append(obj)
    if finish not in {"Sky", "Rain", "City", "Windows"}:
        offset = len(vertices)
        vertices.extend(obj.matrix_world @ v.co for v in obj.data.vertices)
        polygons.extend(tuple(i + offset for i in face.vertices) for face in obj.data.polygons)

tree = BVHTree.FromPolygons(vertices, polygons)
# Cosine-weighted hemisphere, shared between vertices for clean flat walls.
samples = []
for i in range(24):
    phi = i * 2.39996323
    r = math.sqrt((i + .5) / 24)
    samples.append(Vector((r * math.cos(phi), r * math.sin(phi), math.sqrt(1 - r*r))))


def visibility(point, normal):
    rotate = normal.to_track_quat("Z", "Y")
    start = point + normal * .006
    occlusion = 0
    for sample in samples:
        distance = tree.ray_cast(start, rotate @ sample, .94)[3]
        if distance is not None:
            occlusion += 1 - distance / .94
    return max(.19, 1 - 1.23 * occlusion / len(samples))


bpy.ops.object.select_all(action="DESELECT")
for name, objects in batches.items():
    origin = objects[0].location if name in animated else Vector()
    points, faces, colors, smooth = [], [], [], []
    for obj in objects:
        mesh = obj.data
        offset = len(points)
        palette = mesh.color_attributes["Color"].data
        rotate = obj.matrix_world.to_3x3().inverted().transposed()
        for v in mesh.vertices:
            p = obj.matrix_world @ v.co
            points.append(p - origin)
            r, g, b, _ = palette[v.index].color
            ao = 1
            if obj["finish"] in {"Paint", "Wood", "Metal", "Grille"} and obj["assembly"] != "Parquet":
                ao = visibility(p, (rotate @ v.normal).normalized())
            colors.extend((r * ao, g * ao, b * (.15 + .85 * ao), 1))
        for polygon in mesh.polygons:
            faces.append(tuple(offset + i for i in polygon.vertices))
            smooth.append(polygon.use_smooth)
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(points, [], faces)
    mesh.polygons.foreach_set("use_smooth", smooth)
    color = mesh.color_attributes.new("Color", "BYTE_COLOR", "POINT")
    color.data.foreach_set("color", colors)
    mesh.update()
    out = bpy.data.objects.new(name, mesh)
    scene.collection.objects.link(out)
    out.location = origin
    out.select_set(True)

bpy.ops.export_scene.gltf(
    filepath=str(Path(bpy.data.filepath).with_suffix(".glb")),
    export_format="GLB", export_materials="NONE", use_selection=True,
    export_colors=True, export_animations=False,
)
