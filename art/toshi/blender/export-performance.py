"""Bake Toshi's Blender performance as one vertex-colored skin for Three.js.

Run in a fresh background session with toshi-performance.blend or
toshi-rig.blend (bind pose for the live stage). Only the
adjacent GLB is written. The editable source retains its constraints and props.
"""

from collections import defaultdict
from pathlib import Path

import bpy


def collect_skin(rig, live):
    """Collect the bind mesh in armature space, including the guitar and lead."""
    parts = [o for o in rig.children_recursive if o.type in {"MESH", "CURVE"}]
    for obj in parts:
        if obj.type == "CURVE":
            obj.data.resolution_u = 2 if live else 3
            obj.data.bevel_resolution = 1
        for modifier in obj.modifiers:
            if modifier.type == "SUBSURF":
                modifier.levels = min(1, modifier.levels)
            elif modifier.type == "BEVEL":
                modifier.segments = 1 if live else 2

    bpy.context.view_layer.update()
    deps = bpy.context.evaluated_depsgraph_get()
    to_local = rig.matrix_world.inverted()
    vertices, faces, colors, smooth = [], [], [], []
    weights = defaultdict(list)
    for obj in parts:
        # Rigid details like the tuning pegs inherit the nearest bone parent.
        parent = obj
        while parent.parent and parent.parent_type != "BONE":
            parent = parent.parent
        evaluated = obj.evaluated_get(deps)
        mesh = evaluated.to_mesh()
        transform = to_local @ evaluated.matrix_world
        mirrored = transform.determinant() < 0
        offset = len(vertices)
        for vertex in mesh.vertices:
            if vertex.groups:
                for group in vertex.groups:
                    if group.weight > 0:
                        name = obj.vertex_groups[group.group].name
                        weights[name, group.weight].append(len(vertices))
            else:
                if not parent.parent_bone:
                    raise ValueError(f"Unbound vertex in {obj.name}")
                weights[parent.parent_bone, 1.0].append(len(vertices))
            vertices.append(transform @ vertex.co)
        palette = [tuple(slot.material.diffuse_color) for slot in obj.material_slots]
        for poly in mesh.polygons:
            indices = tuple(offset + i for i in poly.vertices)
            faces.append(indices[::-1] if mirrored else indices)
            colors.extend(palette[poly.material_index] * len(indices))
            smooth.append(poly.use_smooth and len(indices) <= 4)
        evaluated.to_mesh_clear()

    mesh = bpy.data.meshes.new("Toshi")
    mesh.from_pydata(vertices, [], faces)
    mesh.polygons.foreach_set("use_smooth", smooth)
    color = mesh.color_attributes.new("Color", "BYTE_COLOR", "CORNER")
    color.data.foreach_set("color", colors)
    mesh.update()
    skin = bpy.data.objects.new("Toshi", mesh)
    bpy.context.scene.collection.objects.link(skin)
    skin.parent = rig
    for (name, weight), indices in weights.items():
        if name not in rig.data.bones:
            raise ValueError(f"Missing bone for {name}")
        group = skin.vertex_groups.get(name) or skin.vertex_groups.new(name=name)
        group.add(indices, weight, "REPLACE")
    skin.modifiers.new("Skin", "ARMATURE").object = rig
    return skin


rig = bpy.data.objects["Toshi | Pocket"]
bpy.ops.object.mode_set(mode="OBJECT")
bpy.ops.object.select_all(action="DESELECT")
rig.select_set(True)
for collection in rig.data.collections:
    collection.is_visible = True
rig.data.pose_position = "REST"
live = not (rig.animation_data and rig.animation_data.action)
skin = collect_skin(rig, live)
skin.select_set(True)

# The two-bone IK chains need to be evaluated every frame, including bones
# with no direct animation curves of their own.
if not live:
    rig.data.pose_position = "POSE"
bpy.context.scene.frame_set(1)
bpy.ops.export_scene.gltf(
    filepath=str(Path(bpy.data.filepath).with_suffix(".glb")),
    use_selection=True,
    export_format="GLB",
    export_materials="NONE",
    export_colors=True,
    export_animations=not live,
    export_animation_mode="ACTIVE_ACTIONS",
    export_nla_strips_merged_animation_name="After Hours",
    # The fretting thumb holds a constant grip throughout the take. Keep its
    # pose even though it has no keyframes in the source action.
    export_reset_pose_bones=False,
    export_optimize_animation_keep_anim_armature=True,
    export_anim_slide_to_zero=True,
    export_force_sampling=True,
)
