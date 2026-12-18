import { readFileSync } from "node:fs";
import { Vector3 } from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { expect, it } from "vitest";
import { loadChart, type ChartJSON } from "../src/core/chart";
import { Engine } from "../src/core/engine";
import type { NoteEvent } from "../src/core/types";
import { GUITAR_STRINGS } from "../src/core/fretboard";
import { ToshiScore, fretX, stringZ } from "../src/ui/toshi-score";
import { rigToshi } from "../src/ui/toshi-stage";
import night from "../public/charts/night-shift.json";
import late from "../public/charts/late-set.json";
import blues from "../public/charts/blues-in-a.json";

async function model() {
  const bytes = readFileSync("src/ui/art/toshi.glb");
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  return (await loader.parseAsync(Uint8Array.from(bytes).buffer, "")).scene;
}

it.each([night, { ...late, band: { ...late.band, guitar: "jazz-guitar" } }, blues])(
  "lands on the sounding strings of $title", async song => {
    const engine = new Engine(loadChart(song as ChartJSON), { seed: 4, countIn: 0 });
    const score = new ToshiScore();
    const scene = await model();
    const play = rigToshi(scene);
    const part = (name: string) => scene.getObjectByName(name)!;
    const guitar = part("Guitar");
    let start = 0, count = 0;
    for (let i = 0; i < 24; i++) {
      const plan = engine.nextBar()!;
      const beat = 60 / plan.bpm;
      const previous = new Set(score.strokes);
      score.commit(plan.events, t => start + beat * t, beat);
      const strokes = score.strokes.filter(hit => !previous.has(hit));
      const notes = plan.events.filter(e => e.part === "guitar" && e.vel > 0);
      expect(strokes.flatMap(hit => hit.notes).map(n => n.pitch).sort()).toEqual(notes.map(n => n.note).sort());
      for (const hit of strokes) {
        expect(new Set(hit.notes.map(n => n.string)).size).toBe(hit.notes.length);
        play(score, hit.time, hit.time / beat, plan);
        const right = guitar.worldToLocal(part("Index3R").localToWorld(new Vector3(0, 0.09027, 0)));
        const row = (hit.notes[0].string + hit.notes.at(-1)!.string) / 2;
        expect(right.distanceTo(new Vector3(0.112, -0.174, stringZ(row, 0.112)))).toBeLessThan(0.002);
        for (const note of hit.notes) {
          expect(GUITAR_STRINGS[note.string] + note.fret).toBe(note.pitch);
          if (note.finger < 0) continue;
          expect(note.x).toBeGreaterThan(fretX(note.fret));
          expect(note.x).toBeLessThan(fretX(note.fret - 1));
          const name = ["Index", "Middle", "Ring", "Little"][note.finger];
          const length = [0.09027, 0.09945, 0.0918, 0.08262][note.finger];
          const pad = guitar.worldToLocal(part(name + "3L").localToWorld(new Vector3(0, length * 0.9, 0)));
          const target = new Vector3(note.x, -0.182, stringZ(note.string, note.x));
          expect(pad.distanceTo(target)).toBeLessThan(0.002);
          count++;
        }
      }
      start += 4 * beat;
    }
    expect(count).toBeGreaterThan(0);
  });

function pick(start: number, note: number, vel = 96): NoteEvent {
  return { part: "guitar", start, note, vel, dur: 0.18 };
}

it("reads direction from the actual roll, including a pushed upstroke across the bar line", () => {
  const part = new ToshiScore();
  part.commit([pick(0.02, 59), pick(0, 52), pick(0.01, 55), pick(1, 56, 0),
    { ...pick(2, 69), part: "player" }], t => 1 + t / 2, 0.5);
  const original = part.sample(1.04);
  part.commit([pick(-0.01, 64), pick(0, 60)], t => 3 + t / 2, 0.5);
  expect(part.strokes.map(s => s.up)).toEqual([false, true]);
  expect(part.sample(1.04)).toEqual({ ...original, after: part.strokes[1] });
  expect(part.sample(0.97).sweep).toBeGreaterThan(part.sample(1.03).sweep);
  expect(part.sample(2.97).sweep).toBeLessThan(part.sample(3.03).sweep);
  expect(part.sample(2.995).touch).toBe(1);
  part.commit([], t => 8 + t / 2, 0.5);
  expect(part.strokes).toHaveLength(0);
});

it("keeps doubled unisons finite and preserves a quick repick", () => {
  const part = new ToshiScore();
  part.commit([pick(0, 60), pick(0, 60), pick(0.03, 60)], t => t, 1);
  expect(part.strokes.map(hit => hit.time)).toEqual([0, 0.03]);
  for (const time of [-0.01, 0, 0.015, 0.03, 0.05]) {
    const { wrist, touch, sweep } = part.sample(time);
    expect([wrist, touch, sweep].every(Number.isFinite)).toBe(true);
  }
});

it("takes smaller strokes on fast runs and ghost notes and settles during a rest", () => {
  function arc(vel: number, gap: number) {
    const part = new ToshiScore();
    part.commit([pick(0, 60, vel), pick(gap, 60, vel)], t => t, 1);
    const at = Math.min(0.105, 0.43 * gap);
    const rest = part.sample(2);
    expect(rest).toMatchObject({ lift: 1, touch: 0, sweep: 0, accent: 0 });
    return part.sample(-at).sweep - part.sample(at).sweep;
  }
  expect(arc(95, 0.12)).toBeLessThan(arc(95, 0.5));
  expect(arc(33, 0.5)).toBeLessThan(arc(110, 0.5));
});

it("answers a player without moving the grip and resets every joint on stop", async () => {
  const scene = await model();
  const pose = rigToshi(scene);
  const plan = new Engine(loadChart(night as ChartJSON), { seed: 4, countIn: 0 }).nextBar()!;
  const part = new ToshiScore(), silent = new ToshiScore();
  const bone = (name: string) => scene.getObjectByName(name)!;
  const snapshot = () => {
    scene.updateMatrixWorld(true);
    const values: number[] = [];
    scene.traverse(o => values.push(...o.matrixWorld.elements));
    return values;
  };
  pose(silent, 0, 0);
  const idle = snapshot();
  part.commit([pick(0, 60), pick(0.012, 64)], t => t, 1);
  pose(part, 0, 0, plan);
  const fret = bone("HandIKL").position.clone();
  pose(part, 0.05, 0.1, plan, undefined, 1);
  expect(bone("Grin").scale.z).toBeGreaterThan(1);
  expect(bone("HandIKL").position.distanceTo(fret)).toBeLessThan(0.001);
  expect(snapshot().every(Number.isFinite)).toBe(true);
  pose(silent, 0, 0);
  expect(snapshot()).toEqual(idle);
});
