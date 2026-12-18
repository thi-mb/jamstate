"""Export a compact, skinned performance from Miko's Blender project.

blender -b art/miko/blender/miko-performance.blend --python-exit-code 1 -P art/miko/blender/export-performance.py

For the live stage mesh, use miko-rig.blend instead, then from the repo root
run npx --yes @gltf-transform/cli@4.5.1 meshopt art/miko/blender/miko-rig.glb web/src/ui/art/miko.glb --level medium
Run in a fresh background session. The rig, piano and facial animation are
baked for glTF playback. The source Blender file is never overwritten.
"""

from pathlib import Path
import bpy
from mathutils import Vector

ctx = bpy.context
scene = ctx.scene
rig = bpy.data.objects["Miko • Seated"]
bpy.ops.object.mode_set(mode="OBJECT")
bpy.ops.object.select_all(action="DESELECT")
rig.select_set(True)
face = rig.pose.bones["Face"]
action = rig.animation_data.action if rig.animation_data else None
if action:
    rig.animation_data.action = None
else:
    for bone in rig.pose.bones:
        bone.matrix_basis.identity()
        for constraint in bone.constraints:
            constraint.mute = True
rig.data.pose_position = "REST"
for name in face.keys():
    face[name] = 0.0
for collection in rig.data.collections:
    collection.is_visible = True
for b in rig.data.bones:
    b.use_deform = True
# Collect objects by the bone they follow. Hands and sleeves already have
# blended vertex weights. Sample the small morph mesh separately so the
# animated expression deltas don't duplicate the piano and body.
body = []
features = []


def blend_wrist(obj):
    # In the live rig the forearm can approach from either side. Taper its
    # final three rings into the palm and let them follow the wrist pivot.
    side = obj.name[-1]
    lower = obj.vertex_groups.new(name="Lower." + side)
    hand = obj.vertex_groups.new(name="Hand.IK." + side)
    local = obj.matrix_world.inverted() @ rig.matrix_world
    for v in obj.data.vertices:
        blend = (0, 0, 0, 0, 0, 0.15, 0.60, 1)[v.index // 20]
        if blend:
            v.co += local.to_3x3() @ Vector((0, -0.088, -0.052)) * blend
            hand.add([v.index], blend, "REPLACE")
        lower.add([v.index], 1 - blend, "REPLACE")


for obj in rig.parent.children_recursive:
    if obj.type not in ("MESH", "CURVE"):
        continue
    if not action and obj.name.startswith("Forearm."):
        blend_wrist(obj)
    if obj.type == "CURVE":
        obj.data.resolution_u = 3 if action else 2
        obj.data.bevel_resolution = 1
    for mod in list(obj.modifiers):
        if mod.type == "SUBSURF":
            mod.levels = min(1, mod.levels)
        if mod.type == "BEVEL":
            mod.segments = 2 if action else 1
        if mod.type == "ARMATURE":
            obj.modifiers.remove(mod)
    if obj.data.shape_keys or obj.animation_data:
        features.append(obj)
    else:
        body.append(obj)
ctx.view_layer.update()
deps = ctx.evaluated_depsgraph_get()
to_local = rig.matrix_world.inverted()


def collect(title, objects):
    vs = []
    fs = []
    colors = []
    weights = {}
    smooth = []
    for obj in objects:
        parent = obj
        while parent.parent and parent.parent_type != "BONE":
            parent = parent.parent
        evaluated = obj.evaluated_get(deps)
        mesh = evaluated.to_mesh()
        local = to_local @ evaluated.matrix_world
        mirror = local.determinant() < 0
        offset = len(vs)
        for vertex in mesh.vertices:
            if vertex.groups:
                for g in vertex.groups:
                    if g.weight > 0:
                        weights.setdefault(
                            (obj.vertex_groups[g.group].name, g.weight), []
                        ).append(len(vs))
            else:
                assert parent.parent_bone, obj.name
                weights.setdefault((parent.parent_bone, 1.0), []).append(len(vs))
            vs.append(local @ vertex.co)
        tint = [tuple(obj.active_material.diffuse_color)] * len(mesh.vertices)
        for poly in mesh.polygons:
            indices = tuple(offset + i for i in poly.vertices)
            fs.append(indices[::-1] if mirror else indices)
            smooth.append(poly.use_smooth and len(indices) <= 4)
            if poly.material_index:
                for i in poly.vertices:
                    tint[i] = tuple(
                        obj.material_slots[poly.material_index].material.diffuse_color
                    )
        colors.extend(tint)
        evaluated.to_mesh_clear()
    mesh = bpy.data.meshes.new(title)
    mesh.from_pydata(vs, [], fs)
    mesh.polygons.foreach_set("use_smooth", smooth)
    color = mesh.color_attributes.new("Color", "BYTE_COLOR", "POINT")
    color.data.foreach_set("color", [v for rgba in colors for v in rgba])
    mesh.update()
    part = bpy.data.objects.new(title, mesh)
    scene.collection.objects.link(part)
    part.parent = rig
    part.select_set(True)
    for (bone, weight), indices in weights.items():
        group = part.vertex_groups.get(bone) or part.vertex_groups.new(name=bone)
        group.add(indices, weight, "REPLACE")
    part.modifiers.new("Skin", "ARMATURE").object = rig
    return part


collect("Miko", body)
expression = collect("Expression", features)
expression.shape_key_add(name="Basis")
for name in list(face.keys()):
    face[name] = 1.0
    rig.update_tag()
    ctx.view_layer.update()
    key = expression.shape_key_add(name=name, from_mix=False)
    index = 0
    for obj in features:
        evaluated = obj.evaluated_get(deps)
        mesh = evaluated.to_mesh()
        local = to_local @ evaluated.matrix_world
        for vertex in mesh.vertices:
            key.data[index].co = local @ vertex.co
            index += 1
        evaluated.to_mesh_clear()
    assert index == len(key.data)
    face[name] = 0.0
    key.slider_min = -1
    if not action:
        continue
    curve = action.fcurves.find(face.path_from_id() + '["' + name + '"]')
    for point in curve.keyframe_points:
        key.value = point.co.y
        key.keyframe_insert(data_path="value", frame=point.co.x)
    action.fcurves.remove(curve)
if action:
    rig.data.pose_position = "POSE"
    rig.animation_data.action = action
scene.frame_set(1)
out = Path(bpy.data.filepath).with_suffix(".glb")
bpy.ops.export_scene.gltf(
    filepath=str(out),
    export_animations=bool(action),
    use_selection=True,
    export_format="GLB",
    export_materials="NONE",
    export_animation_mode="ACTIVE_ACTIONS",
    export_colors=True,
    export_optimize_animation_keep_anim_armature=False,
    export_anim_slide_to_zero=True,
    export_force_sampling=True,
    export_morph=True,
    export_morph_animation=True,
    export_nla_strips_merged_animation_name="Apricot Hour",
)
