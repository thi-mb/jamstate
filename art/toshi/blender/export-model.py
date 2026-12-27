"""Export either Toshi pose, including editable fingers, with Blender 4.0.

From art/toshi/blender, run
    blender -b toshi-session.blend --python-exit-code 1 -P export-model.py
    blender -b toshi.blend --python-exit-code 1 -P export-model.py
"""

import json
from pathlib import Path
import struct

import bpy
from mathutils import Quaternion


def restore_grips(path, grips):
    # Blender 4.0 writes static skins in their bind pose. Apply each finger's
    # local rotation to the joint while leaving its inverse bind matrix intact.
    data = path.read_bytes()
    end = 20 + struct.unpack_from("<I", data, 12)[0]
    document = json.loads(data[20:end])
    nodes = document["nodes"]

    def pose(node, rotations):
        # Joint names repeat across the two hands. Scope them to this rig.
        if node["name"] in rotations:
            x, y, z, w = node.get("rotation", [0, 0, 0, 1])
            q = Quaternion((w, x, y, z)) @ rotations[node["name"]]
            q.normalize()
            node["rotation"] = [q.x, q.y, q.z, q.w]
        for child in node.get("children", []):
            pose(nodes[child], rotations)

    for node in nodes:
        if node["name"] in grips:
            pose(node, grips[node["name"]])

    # Preserve the binary chunk and pad the JSON to a four-byte boundary.
    encoded = json.dumps(document, separators=(",", ":"), ensure_ascii=False).encode()
    encoded += b" " * (-len(encoded) % 4)
    size = 20 + len(encoded) + len(data) - end
    header = data[:8] + struct.pack("<II", size, len(encoded)) + b"JSON"
    path.write_bytes(header + encoded + data[end:])


path = Path(bpy.data.filepath).with_suffix(".glb")
root = bpy.data.objects["TOSHI   /   GUITAR"]
bpy.ops.object.select_all(action="DESELECT")
bpy.context.view_layer.objects.active = root
grips = {}
for obj in [root, *root.children_recursive]:
    obj.select_set(True)
    if obj.type == "ARMATURE":
        grips[obj.name] = {b.name: b.matrix_basis.to_quaternion() for b in obj.pose.bones}
    if obj.type == "CURVE":
        obj.data.resolution_u = 3
        obj.data.bevel_resolution = 1
    for modifier in obj.modifiers:
        if modifier.type == "SUBSURF":
            modifier.levels = min(1, modifier.levels)
        if modifier.type == "BEVEL":
            modifier.segments = 2

# Use the Principled output for interchange. The source file retains its
# Cycles illustration shaders and higher resolution surfaces.
for material in bpy.data.materials:
    if material.use_nodes:
        for node in material.node_tree.nodes:
            if node.type == "OUTPUT_MATERIAL" and node.target == "ALL":
                node.is_active_output = True

bpy.context.view_layer.update()
bpy.ops.export_scene.gltf(
    filepath=str(path),
    export_format="GLB",
    export_apply=True,
    export_extras=True,  # Keep pitch, fret numbers and scale length on the guitar.
    export_animations=False,
    export_rest_position_armature=True,
    use_selection=True,
)
restore_grips(path, grips)
