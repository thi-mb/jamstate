# Side B Studio

The [Blender scene](blender/side-b.blend) contains the room and studio props. The app brings in Toshi, June, Dom, Miko and their instruments separately. Use the [night](concepts/side-b-studio-night.png) and [morning](concepts/side-b-studio-day.png) studies for art direction and the [WebGL still](../../web/src/ui/art/rhythm-section.webp) for the actual framing.

## Editing

The Blender camera marks the wide view. Props have vertex colors and two custom properties. Keep `assembly` for moving parts and `finish` for surface treatments. The [exporter](blender/export-studio.py) bakes short-range occlusion and batches static parts by finish. The rug pattern, window rain, lighting, floor shadows and animation are applied in [Three.js](../../web/src/ui/side-b.ts).

Miko's output cable and the brass plug are part of the room. If the piano moves, adjust the PianoLead objects in Blender and check the sustain pedal, amplifier input and jack alignment. The layout test uses a ray through the current jack.

## Lighting and focus

The [musicians' shader](../../web/src/ui/musician-material.ts) lights the skinned vertex colors in room coordinates. The lamp, window and shelf lights stay in place as the lens moves. Both the players and the room share the daylight value from the device clock.

The [lens](../../web/src/ui/stage-lens.ts) uses the depth buffer for contact shadows, highlights and selective focus. Each shot focuses at its look target with extra room for hands and paired players. Film grain stays fixed in screen space. When adjusting shots, check both ends of the camera move, especially the hair silhouettes, the hands on the keys and the player sitting farther back in each pair.

Keep the sleeping cat's head in the `Sleep` assembly. The ear flick uses the upper corners of the centered mesh and the tilt pivots around the head. A crash from June triggers both gestures on the audio clock.

## Rebuilding

From the project root with Blender 4.0.2 and Node 22, run

```sh
blender -b art/venue/blender/side-b.blend --python-exit-code 1 -P art/venue/blender/export-studio.py
npx --yes @gltf-transform/cli@4.5.1 meshopt art/venue/blender/side-b.glb web/src/ui/art/side-b.glb --level medium
cd web
npm test -- test/side-b.test.ts
```

The uncompressed GLB next to the Blender scene is an intermediate. Only the compressed GLB goes into the web build.
