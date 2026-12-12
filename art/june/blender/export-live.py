"""Run from the project root with Blender 4.0 in background mode.

blender -b art/june/blender/june-session.blend -P art/june/blender/export-live.py

Batch the rigid parts of the approved seated model by joint. The live player
adds its own kit and sticks. Vertex colours keep each part to one draw call.
"""
from pathlib import Path
import bpy
from mathutils import Matrix, Vector

objects = bpy.data.objects
actor = objects["JUNE | brushes"]
scale = actor.scale.x


def origin(name):
    return objects[name].matrix_world.translation / scale


def suffix(index):
    return f".{index:03}" if index else ""


# Keep pivots in model units. Only the hands use grip-local axes.
pivots = {"Body": origin("Chest"), "Head": origin("Head"), "Legs": Vector()}
groups = {"Chest": "Body", "Head": "Head", actor.name: "Legs"}

for i, side in enumerate(("R", "L")):
    grip = "Grip • cue" if i else "Grip • sweep"
    hand, upper, lower = "Hand"+side, "Upper"+side, "Lower"+side
    pivots[hand] = origin(grip)
    groups[grip] = hand
    for name in ("Upper arm", "Short sleeve", "Turned sleeve"):
        groups[name+suffix(2*i)] = upper
    pivots[upper] = origin("Upper arm"+suffix(2*i))
    pivots[lower] = origin("Elbow"+suffix(i))
    groups["Elbow"+suffix(i)] = groups["Forearm"+suffix(2*i)] = lower
    for name in (["Tattoo • crescent", "Tattoo • dot", "Tattoo • dot.001"] if i
                 else ["Tattoo • arching cat", "Cat eyes", "Cat eyes.001"]):
        groups[name] = lower
    for j in (range(6, 10) if i else range(6)):
        groups["Tattoo • line"+suffix(j)] = lower
    for name in ("Wrist", "Wrist bone"):
        groups[name+suffix(i)] = "Wrist"+side
    pivots["Wrist"+side] = origin("Wrist bone"+suffix(i))
    shoe = "Sneaker and sock"+suffix(i)
    groups[shoe] = "Foot"+side
    pivots["Foot"+side] = origin(shoe) + Vector((0,.17,.05))
    groups["Jamstate eye."+side] = "Lid"+side
    groups["Eye stroke."+side] = "Eye"+side
    pivots["Lid"+side] = pivots["Eye"+side] = origin("Jamstate eye."+side)
    groups["Brow."+side] = "Brow"+side
    pivots["Brow"+side] = origin("Head")
    groups["Hammered gold hoop"+suffix(i)] = "Hoop"+side
    pivots["Hoop"+side] = origin("Ear / jewellery"+suffix(i)) + Vector((0,-.038,-.081))
groups["Signature rolling forelock"] = "Wave"
pivots["Wave"] = origin("Head") + Vector((0,-.18,.38))
groups["Half smile"] = "Smile"
pivots["Smile"] = origin("Head") + Vector((.08,-.36,-.28))

batches = {name: ([], [], []) for name in pivots}
for obj in actor.children_recursive:
    for mod in obj.modifiers:
        if mod.type == "SUBSURF":
            mod.levels = min(1, mod.levels) if obj.name.startswith((
                "Face", "Boxy", "Marcel", "Side flick", "White crop", "Signature", "Finger", "Thumb",
                "Brow", "Half smile", "Upper lid", "Nose", "Camp collar", "Lapel",
            )) else 0
    if obj.type == "CURVE":
        obj.data.resolution_u = 3
        obj.data.bevel_resolution = 1
deps = bpy.context.evaluated_depsgraph_get()
for obj in actor.children_recursive:
    if obj.type not in {"MESH", "CURVE"}:
        continue
    parent = obj
    while parent.name not in groups:
        parent = parent.parent
    name = groups[parent.name]
    if name.startswith("Hand"):
        continue  # Keep the grip anchor. The player attaches the shared finger rig.
    verts, faces, colors = batches[name]
    evaluated = obj.evaluated_get(deps)
    mesh = evaluated.to_mesh()
    transform = (Matrix.Translation(-pivots[name])
                 @ Matrix.Scale(1/scale, 4) @ obj.matrix_world)
    start = len(verts)
    verts.extend(transform @ v.co for v in mesh.vertices)
    faces.extend(tuple(start+j for j in f.vertices) for f in mesh.polygons)
    colors.extend([tuple(obj.active_material.diffuse_color)] * len(mesh.vertices))
    evaluated.to_mesh_clear()

bpy.ops.object.select_all(action="DESELECT")
for name, (vertices, polygons, colors) in batches.items():
    if not vertices:
        anchor = bpy.data.objects.new("Live"+name, None)
        bpy.context.scene.collection.objects.link(anchor)
        anchor.location = pivots[name]
        anchor.select_set(True)
        continue
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(vertices, [], polygons)
    mesh.polygons.foreach_set("use_smooth", [True]*len(polygons))
    attribute = mesh.color_attributes.new("Color", "BYTE_COLOR", "POINT")
    attribute.data.foreach_set("color", [v for color in colors for v in color])
    mesh.update()
    part = bpy.data.objects.new("Live"+name, mesh)
    bpy.context.scene.collection.objects.link(part)
    part.location = pivots[name]
    part.select_set(True)
bpy.ops.export_scene.gltf(
    filepath=str(Path("web/src/ui/art/june.glb").resolve()), export_format="GLB",
    use_selection=True, export_animations=False, export_colors=True,
)
