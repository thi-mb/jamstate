# Toshi · Guitar

The [character sheet](design-sheet.png) is the visual reference. The Blender scenes use the band's Cycles studio lighting. Select the root `TOSHI   /   GUITAR` to move the musician and his equipment together.

| Study | Blender source | Three.js export | Renders |
| --- | --- | --- | --- |
| Neutral | [toshi.blend](blender/toshi.blend) | [toshi.glb](blender/toshi.glb) | [Front](blender/toshi-front.png) · [Right](blender/toshi-side.png) · [Back](blender/toshi-back.png) |
| Playing | [toshi-session.blend](blender/toshi-session.blend) | [toshi-session.glb](blender/toshi-session.glb) | [Full pose](blender/toshi-hero.png) · [Face](blender/toshi-face.png) · [Hands and guitar](blender/toshi-guitar.png) |
| After Hours | [toshi-performance.blend](blender/toshi-performance.blend) | [toshi-performance.glb](blender/toshi-performance.glb) | [Watch with sound](blender/toshi-performance.mp4) |

The [quartet render](blender/toshi-quartet.png) checks proportions alongside June, Dom and Miko.

## After Hours

Play frames 1–320 at 30 fps for Toshi's 102 BPM audition. The performance file includes the music, chord markers and a text block called `After Hours • Guitar chart` listing the string, fret and finger for each note. The `After Hours` camera cuts to the hands for the turnaround. Switch to `Full body` to watch the entire take from one angle. The [sample credits](../../web/public/samples/LICENSE.md) cover the instruments in the recording.

For a new take, start with [toshi-rig.blend](blender/toshi-rig.blend). In Pose Mode on `Toshi | Pocket`:

- Move `Guitar` to carry both hands with the instrument. Use `Hand.IK.L` for fretting and `Hand.IK.R` for picking. The elbow controls set the bend direction.
- Show the `Hands` and `Face` bone collections for individual finger and expression controls.
- Rotate `Toe.L` to tap the heel while keeping the ball of the foot planted.

The performance GLB has one vertex-colored skin and one baked `After Hours` clip. Audio and camera cuts stay in Blender and the MP4. The live stage uses a separate [compressed bind pose](../../web/src/ui/art/toshi.glb) from the same rig.

## Live in Side B

[ToshiScore](../../web/src/ui/toshi-score.ts) groups the guitar part's rolled notes on the audio clock and reads the direction from the order of their pitches. It searches standard tuning across 22 frets, favoring compact shapes close to the previous grip. A cluster that cannot fit on separate strings under four fingers falls back to its outside voices for the gesture. The audio always plays the original notes.

[The stage rig](../../web/src/ui/toshi-stage.ts) aims the fingertips in the guitar's local frame and solves the elbows and knees as the body moves. [Band chemistry](../../web/src/ui/band-chemistry.ts) schedules looks and responses on shared attacks. Toshi stays in the room when muted or left out of the lineup.

Try **Night Shift** for fast upstrokes, **Late Set** with the jazz quartet for shell voicings, or **Blues in A** for power chords. Switch back to the jazz trio to see Toshi sit out.

## Guitar coordinates

Old Plum is a right-handed single-cut electric. In the guitar's Blender coordinates, +X runs from the bridge to the nut and +Z points toward the low E. After glTF export these become +X and +Y. In the static session export the guitar node carries `bridge_x`, `nut_x` and `scale_length` in local units. Fret objects carry `fret` (1–22), and the six string objects carry `midi` (40, 45, 50, 55, 59, 64). The static left hand is set up for a rootless G13 voicing on D3, G3 and B3 at frets 3, 4 and 5.

## Re-export

From the repository root, use Blender 4.0.2. The static exporter preserves both finger poses on their respective skeletons. The performance exporter samples the unified rig with its IK constraints at every frame.

```sh
blender -b art/toshi/blender/toshi.blend --python-exit-code 1 -P art/toshi/blender/export-model.py
blender -b art/toshi/blender/toshi-session.blend --python-exit-code 1 -P art/toshi/blender/export-model.py
blender -b art/toshi/blender/toshi-performance.blend --python-exit-code 1 -P art/toshi/blender/export-performance.py
```

Rebuild the live asset with Node 22. The uncompressed `toshi-rig.glb` is an intermediate.

```sh
blender -b art/toshi/blender/toshi-rig.blend --python-exit-code 1 -P art/toshi/blender/export-performance.py
npx --yes @gltf-transform/cli@4.5.1 meshopt art/toshi/blender/toshi-rig.glb web/src/ui/art/toshi.glb --level medium
cd web
npm test -- test/toshi.test.ts test/chemistry.test.ts test/side-b.test.ts
```
