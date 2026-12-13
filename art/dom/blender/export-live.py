"""From the repo root with Blender 4.0:
blender -b art/dom/blender/dom-session.blend --python-exit-code 1 -P art/dom/blender/export-live.py

Batch by moving part for the rehearsal room. The player supplies the shared
musician hands. Keep the bass's local axes so pitches map directly to frets.
"""
from pathlib import Path

import bpy
from mathutils import Matrix

objects = bpy.data.objects
root = objects["DOM   /   BASS"]
bass = next(o for o in root.children if o.name.startswith("Maraschino IV"))
to_stage = root.matrix_world.inverted()


def frame(obj):
    matrix = to_stage @ obj.matrix_world
    return Matrix.LocRotScale(matrix.translation, matrix.to_quaternion(), None)


pivots = {
    "Body": Matrix.Translation(objects["Chest"].location),
    "Head": frame(objects["Head"]),
    "Bass": frame(bass),
    "Legs": Matrix.Identity(4),
    "Signet": Matrix.Translation(to_stage @ objects["Signet"].matrix_world.translation),
}
parts = {root.name: "Body", "Head": "Head", bass.name: "Bass", "Signet": "Signet"}
# Hold the top of the smile under the moustache as the jaw opens.
pivots["Grin"] = pivots["Head"] @ Matrix.Translation((0, -.648, -.133))
parts["Smile"] = parts["Teeth"] = "Grin"
for obj in root.children:
    if obj.name.startswith(("Tennis shoe", "Selvedge")):
        parts[obj.name] = "Legs"

for side, suffix, elbow in [("R", "", (-2.021, -.798, 4.015)), ("L", ".001", (1.543, -.612, 3.632))]:
    for part in ("Sleeve", "Arm"):
        name = part + "." + side
        parts[name] = part + side
        pivots[part + side] = Matrix.Translation(to_stage @ objects[name].matrix_world.translation)
    pivots["Elbow" + side] = Matrix.Translation(elbow)
    pivots["Grip" + side] = frame(objects["Wrist." + side])
    for name, part in [("Eye", "Eye"), ("Upper lid", "Lid"), ("Arch", "Brow")]:
        parts[name + suffix] = part + side
        pivot = pivots["Head"].copy()
        pivot.translation = to_stage @ objects["Eye" + suffix].matrix_world.translation
        pivots[part + side] = pivot

# A small accent on the sounding string only.
for string in "EADG":
    parts[string + " string"] = "String" + string
    pivots["String" + string] = pivots["Bass"]

for obj in root.children_recursive:
    if obj.type == "MESH" and obj.name.startswith((
        "Camp shirt", "Swell", "Yoke", "Beard", "Stud", "Button", "Knob", "Hinge",
        "Barrel leg", "Bridge", "Ear", "Cloverleaf", "Pearl dot", "Sideburn", "Signet",
    )):
        obj.modifiers.new("Stage detail", "DECIMATE").ratio = 0.38
    for mod in obj.modifiers:
        if mod.type == "SUBSURF":
            mod.levels = min(1, mod.levels) if obj.name.startswith((
                "Arm.", "Crown", "Camp sleeve", "Handlebar", "Arch", "Upper lid",
            )) else 0
        if mod.type == "BEVEL":
            mod.segments = 2
    if obj.type == "CURVE":
        obj.data.resolution_u = 3
        obj.data.bevel_resolution = 0

deps = bpy.context.evaluated_depsgraph_get()
batches = {name: ([], [], []) for name in pivots}
for obj in root.children_recursive:
    if obj.type not in {"MESH", "CURVE"} or obj.name.startswith("Hand."):
        continue
    # The vinyl artwork faces away from the fixed stage camera.
    if obj.name.startswith(("Record", "Groove", "Needle", "Closed eye", "Snout", "Gold outline")):
        continue
    parent = obj
    while parent.name not in parts:
        parent = parent.parent
    key = parts[parent.name]
    verts, faces, colors = batches[key]
    evaluated = obj.evaluated_get(deps)
    mesh = evaluated.to_mesh()
    transform = pivots[key].inverted() @ to_stage @ obj.matrix_world
    start = len(verts)
    verts.extend(transform @ v.co for v in mesh.vertices)
    colors.extend([tuple(obj.active_material.diffuse_color)] * len(mesh.vertices))
    for face in mesh.polygons:
        indices = tuple(start + i for i in face.vertices)
        faces.append(indices[::-1] if key == "Signet" else indices)
    evaluated.to_mesh_clear()

bpy.ops.object.select_all(action="DESELECT")
for key, (verts, faces, colors) in batches.items():
    mesh = None
    if verts:
        mesh = bpy.data.meshes.new(key)
        mesh.from_pydata(verts, [], faces)
        mesh.polygons.foreach_set("use_smooth", [len(f) <= 4 for f in faces])
        tint = mesh.color_attributes.new("Color", "BYTE_COLOR", "POINT")
        tint.data.foreach_set("color", [v for color in colors for v in color])
        mesh.update()
    part = bpy.data.objects.new("Dom" + key, mesh)
    bpy.context.scene.collection.objects.link(part)
    part.matrix_world = pivots[key]
    part.select_set(True)

bpy.ops.export_scene.gltf(
    filepath=str(Path("web/src/ui/art/dom.glb").resolve()), export_format="GLB",
    use_selection=True, export_animations=False, export_colors=True,
)
