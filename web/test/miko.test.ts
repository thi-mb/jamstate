import { readFileSync } from "node:fs";
import { Quaternion, SkinnedMesh, Vector3 } from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { describe, expect, it } from "vitest";
import { loadChart, type ChartJSON } from "../src/core/chart";
import { Engine } from "../src/core/engine";
import { BandChemistry } from "../src/ui/band-chemistry";
import { keyPosition, MikoScore } from "../src/ui/miko-score";
import { rigMiko } from "../src/ui/miko-stage";
import blues from "../public/charts/blues-in-a.json";
import lateSet from "../public/charts/late-set.json";
import nightShift from "../public/charts/night-shift.json";

async function loadRig() {
  const bytes = readFileSync("src/ui/art/miko.glb");
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  return loader.parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), "");
}

const key = (note: number, start: number, dur = 0.3, vel = 90) => ({ note, start, dur, vel, part: "chords" as const });
const clock = (t: number) => t;

describe("Miko's comping", () => {
  it("groups a roll but observes the audio clock for each strike and release", () => {
    const score = new MikoScore();
    score.commit([key(63, 1.02), key(55, 1), key(60, 1.01), key(72, 2, 1, 0),
      { ...key(62, 1), part: "player" }, { ...key(70, 2), part: "pad" }], clock, 1);
    expect(score.chords).toHaveLength(1);
    const { notes } = score.chords[0];
    expect(notes.map(n => n.pitch)).toEqual([55, 60, 63]);
    const frame = score.sample(1);
    expect(frame.depth(notes[0])).toBe(1);
    expect(frame.depth(notes[2])).toBeLessThan(frame.depth(notes[1]));
    expect(score.sample(1.02).depth(notes[2])).toBe(1);
    expect(score.sample(1.4).depth(notes[2])).toBe(0);
    expect(score.sample(3)).toMatchObject({ L: -4, R: 2, accent: 0 });
  });

  it("prepares across bar lines, lifts for a repeat and gives a louder attack more height", () => {
    function phrase(velocity: number) {
      const score = new MikoScore();
      score.commit([key(60, 3, 1)], clock, 1);
      score.commit([key(79, -0.04, 1, velocity), key(79, 0.46)], t => 4 + t / 2, 0.5);
      return score;
    }
    const score = phrase(110);
    const pickup = score.sample(3.87);
    expect(pickup.pickup).toBeGreaterThan(phrase(40).sample(3.87).pickup);
    expect(pickup.R).toBeGreaterThan(score.sample(3.5).R);
    expect(score.sample(4.05).before?.notes[0]).toMatchObject({ pitch: 79, time: 3.98, end: 4.48 });
    expect(score.sample(4.14).depth(score.chords[1].notes[0])).toBe(0);
    expect(score.sample(4.23).depth(score.chords[2].notes[0])).toBe(1);
    score.commit([], () => 8, 1);
    expect(score.chords).toHaveLength(0);
  });

  it.each([lateSet, blues, nightShift])("fingers every note of $title without crossing hands", raw => {
    const chart = loadChart(raw as ChartJSON);
    const engine = new Engine(chart, { seed: 3, countIn: 0 });
    const score = new MikoScore();
    let count = 0;
    for (let bar = 0; bar < 80; bar++) {
      const plan = engine.nextBar();
      if (!plan) break;
      const dt = 60 / plan.bpm;
      const at = (start: number) => (bar * chart.beatsPerBar + start) * dt;
      score.commit(plan.events, at, dt);
      for (const e of plan.events.filter(e => e.part === "chords" && e.vel)) {
        const frame = score.sample(at(e.start));
        const chord = frame.before!;
        expect(frame.R - frame.L).toBeGreaterThanOrEqual(1);
        const touches = [...chord.L.touches, ...chord.R.touches];
        const touch = touches.find(t => t.note.pitch === e.note)!;
        expect(frame.depth(touch.note)).toBe(1);
        expect(touch.note.end).toBeCloseTo(at(e.start) + e.dur * dt);
        if (touch.note.black) expect([1, 2, 3]).toContain(touch.finger);
        count++;
      }
    }
    expect(count).toBeGreaterThan(100);
  });
});

it("lands the skinned fingertip pads on the moving keys, then returns to rest", async () => {
  const { scene, animations } = await loadRig();
  expect(animations).toHaveLength(0);
  const mesh = scene.getObjectByName("Miko") as SkinnedMesh;
  const pose = rigMiko(scene);
  const keys = mesh.skeleton.bones.filter(b => b.name.startsWith("Key"));
  expect(keys).toHaveLength(73);
  for (const key of keys) {
    const pitch = Number(key.name.slice(3, 6));
    expect(key.position.x).toBeCloseTo(-0.106 * keyPosition(pitch), 4);
  }
  const pads = new Map<string, number[]>();
  const joints = mesh.geometry.attributes.skinIndex;
  for (let i = 0; i < joints.count; i++) {
    const name = mesh.skeleton.bones[joints.getX(i)].name;
    if (!/3[LR]$/.test(name)) continue;
    if (!pads.has(name)) pads.set(name, []);
    pads.get(name)!.push(i);
  }
  const score = new MikoScore();
  const chords = [[50, 55, 56, 60], [53, 57, 60, 62], [60, 63, 67, 70], [66, 69, 72, 74]];
  score.commit(chords.flatMap((pitches, time) => pitches.map(p => key(p, time))), clock, 1);
  for (const chord of score.chords) {
    pose(score, chord.time, chord.time);
    scene.updateMatrixWorld();
    for (const side of ["L", "R"] as const) {
      for (const { note, finger } of chord[side].touches) {
        const key = keys.find(b => Number(b.name.slice(3, 6)) === note.pitch)!;
        expect(key.rotation.x).toBeCloseTo(note.black ? -0.104 : -0.047);
        const digit = ["Thumb", "Index", "Middle", "Ring", "Little"][finger];
        let gap = Infinity, offset = Infinity;
        for (const i of pads.get(digit + "3" + side)!) {
          const v = mesh.getVertexPosition(i, new Vector3());
          const d = v.y - (note.black ? 2.783 : 2.706) - Math.tan(key.rotation.x) * (2.279 - v.z);
          if (d < gap) {
            gap = d;
            offset = Math.abs(v.x - key.position.x);
          }
        }
        expect(Math.abs(gap)).toBeLessThan(0.003);
        expect(offset).toBeLessThan(note.black ? 0.027 : 0.052);
      }
    }
  }
  pose(new MikoScore(), 0, 0);
  expect(keys.every(k => k.rotation.x === 0)).toBe(true);
});

it("keeps both wrists connected and the base knuckles rounded through changes of register", async () => {
  const { scene } = await loadRig();
  const score = new MikoScore();
  score.commit([key(60, 0), key(65, 0), key(75, 0.3), key(82, 0.5), key(53, 1), key(55, 1)], clock, 1);
  const checks = (["L", "R"] as const).map(side => {
    const pos = (n: string) => scene.getObjectByName(n + side)!.getWorldPosition(new Vector3());
    const length = () => pos("Lower").distanceTo(pos("HandIK"));
    const rest = length();
    const bases = ["Index", "Middle", "Ring", "Little"].map(name => {
      const bone = scene.getObjectByName(name + "1" + side)!;
      const inverse = bone.quaternion.clone().invert();
      return () => inverse.clone().multiply(bone.quaternion).x;
    });
    return () => {
      expect(length()).toBeCloseTo(rest, 5);
      for (const flex of bases) expect(flex()).toBeGreaterThan(0);
    };
  });
  const pose = rigMiko(scene);
  for (let frame = 0; frame < 100; frame++) {
    pose(score, frame / 60, frame / 30);
    for (const check of checks) check();
  }
});

it("turns smoothly from a section cue to the player without pulling a finger off a held note", async () => {
  const { scene } = await loadRig();
  const pose = rigMiko(scene);
  const score = new MikoScore(), band = new BandChemistry();
  const plan = new Engine(loadChart(lateSet as ChartJSON), { seed: 3, countIn: 0 }).nextBar()!;
  const head = scene.getObjectByName("Head")!;
  const previous = new Quaternion();
  const position = new Vector3();
  const at = (beat: number) => 0.5 * beat;
  const chord = [53, 57, 60, 62].map(n => key(n, 0, 10));
  const change = { ...plan, barInSection: plan.sectionBars - 1, events: [...plan.events, ...chord] };
  band.commit(change, at, 4);
  score.commit(chord, at, 0.5);
  const digit = ["Thumb", "Index", "Middle", "Ring", "Little"][score.chords[0].R.touches[0].finger];
  const finger = scene.getObjectByName(digit + "3R")!;
  let peak = 0;
  const towardKit = new Quaternion();
  for (let frame = 0; frame <= 240; frame++) {
    const now = frame / 60;
    pose(score, now, 2 * now, change, now >= 2.35 ? 1 : 0, band.sample(now).miko);
    const q = head.getWorldQuaternion(new Quaternion());
    if (frame > 0) peak = Math.max(peak, q.angleTo(previous));
    else finger.getWorldPosition(position);
    previous.copy(q);
    if (frame === 120) towardKit.copy(q);
    expect(finger.getWorldPosition(new Vector3()).distanceTo(position)).toBeLessThan(0.0001);
  }
  expect(peak).toBeLessThan(0.075);
  expect(previous.angleTo(towardKit)).toBeGreaterThan(0.8);
});
