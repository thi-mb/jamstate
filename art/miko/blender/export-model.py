"""Run with blender -b miko-session.blend -P export-model.py (or use miko.blend)."""

import json
import struct
from pathlib import Path

import bpy
from mathutils import Quaternion


def select_model():
    """Export the character hierarchy without the studio or its lighting."""
    root = bpy.data.objects["MIKO   /   KEYS"]
    bpy.ops.object.select_all(action="DESELECT")
    bpy.context.view_layer.objects.active = root
    rigs = {}
    for obj in [root, *root.children_recursive]:
        obj.select_set(True)
        if obj.type == "ARMATURE":
            rigs[obj.name] = {
                bone.name: bone.matrix_basis.to_quaternion() for bone in obj.pose.bones
            }
        if obj.type == "CURVE":
            obj.data.resolution_u = 3
            obj.data.bevel_resolution = 1
        for modifier in obj.modifiers:
            if modifier.type == "SUBSURF":
                modifier.levels = min(1, modifier.levels)
            if modifier.type == "BEVEL":
                modifier.segments = 2

    # Use the portable Principled material output in place of the Cycles toon shader.
    for material in bpy.data.materials:
        if material.use_nodes:
            for node in material.node_tree.nodes:
                if node.type == "OUTPUT_MATERIAL" and node.target == "ALL":
                    node.is_active_output = True
    bpy.context.view_layer.update()
    return rigs


def set_hand_pose(path, rigs):
    """Keep the bind matrices and set the fingers' initial local rotations."""
    data = path.read_bytes()
    # GLB has a 12-byte header and an 8-byte header for each chunk.
    end = 20 + struct.unpack_from("<I", data, 12)[0]
    gltf = json.loads(data[20:end])
    nodes = gltf["nodes"]

    def pose(node, rotations):
        if node["name"] in rotations:
            x, y, z, w = node.get("rotation", [0, 0, 0, 1])
            q = Quaternion((w, x, y, z)) @ rotations[node["name"]]
            q.normalize()
            node["rotation"] = [q.x, q.y, q.z, q.w]
        for child in node.get("children", []):
            pose(nodes[child], rotations)

    # Left and right hands share bone names, so apply each pose inside its own rig.
    for node in nodes:
        if node.get("name") in rigs:
            pose(node, rigs[node["name"]])

    payload = json.dumps(gltf, separators=(",", ":"), ensure_ascii=False).encode()
    payload += b" " * (-len(payload) % 4)
    size = 20 + len(payload) + len(data) - end
    path.write_bytes(
        data[:8] + struct.pack("<II", size, len(payload)) + b"JSON" + payload + data[end:]
    )


if __name__ == "__main__":
    output = Path(bpy.data.filepath).with_suffix(".glb")
    poses = select_model()
    bpy.ops.export_scene.gltf(
        filepath=str(output),
        export_format="GLB",
        export_apply=True,
        use_selection=True,
        export_animations=False,
    )
    set_hand_pose(output, poses)
    print("Exported", output)
