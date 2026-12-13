import { readFileSync } from "node:fs";
import { Group, SkinnedMesh, Vector3 } from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { describe, expect, it } from "vitest";
import { loadChart, type ChartJSON } from "../src/core/chart";
import { Engine } from "../src/core/engine";
import { TUNINGS } from "../src/core/fretboard";
import { DomScore, fretX } from "../src/ui/dom-score";
import { rigDom } from "../src/ui/dom-stage";
import nightShift from "../public/charts/night-shift.json";

const bass = (note: number, start: number, dur = 0.8, vel = 96) => ({ part: "bass" as const, note, start, dur, vel });
const seconds = (beat: number) => beat;

describe("Dom's four-string part", () => {
  it("tracks sounding pitches and gate times in a real chart", () => {
    const engine = new Engine(loadChart(nightShift as ChartJSON), { seed: 3, countIn: 0 });
    const score = new DomScore();
    let count = 0;
    for (let bar = 0; bar < 20; bar++) {
      const plan = engine.nextBar()!;
      const spb = 60 / plan.bpm;
      const clock = (t: number) => (bar * 4 + t) * spb;
      score.commit(plan.events, clock, spb);
      for (const event of plan.events.filter(e => e.part === "bass")) {
        const { before, touch } = score.sample(clock(event.start));
        expect(before?.time).toBe(clock(event.start));
        expect(before!.end).toBeCloseTo(clock(event.start) + event.dur * spb);
        expect(TUNINGS.bass.strings[before!.string] + before!.fret).toBe(event.note);
        expect(touch).toBe(1);
        count++;
      }
      expect(score.notes.every(n => n.end >= clock(0) - 2.5)).toBe(true);
    }
    expect(count).toBeGreaterThan(30);
  });

  it("prepares across bar lines, releases open strings and plays skipped frames by time", () => {
    const score = new DomScore();
    score.commit([bass(28, 3.6), { ...bass(38, 3.9), part: "drums" }], seconds, 1);
    score.commit([bass(35, -0.03), bass(39, 0.5), bass(41, 1, 0.3, 0)], t => 4 + 0.5 * t, 0.5);
    expect(score.notes.map(n => n.pluck)).toEqual([0, 1, 0]);
    expect(score.sample(3.6).before).toMatchObject({ string: 3, fret: 0, finger: -1 });
    expect(score.sample(3.92).mix).toBeGreaterThan(0);
    expect(score.sample(4.25).before?.time).toBe(4.25);
    expect(score.sample(6)).toMatchObject({ settle: 1, touch: 0, pull: 0, press: 0 });
    expect(new DomScore().sample(0)).toMatchObject({ mix: 0, settle: 1, accent: 0 });
  });

  it("uses velocity and the space between attacks for the follow-through", () => {
    const sample = (velocity: number, gap: number) => {
      const score = new DomScore();
      score.commit([bass(32, 0, 0.1, velocity), bass(32, gap)], seconds, 1);
      return score.sample(0.06).pull;
    };
    expect(sample(120, 0.5)).toBeGreaterThan(sample(45, 0.5));
    expect(sample(120, 0.5)).toBeGreaterThan(sample(120, 0.11));
  });
});

async function load(name: string): Promise<Group> {
  const data = readFileSync(`src/ui/art/${name}.glb`);
  return (await new GLTFLoader().parseAsync(Uint8Array.from(data).buffer, "")).scene;
}

it("lands both hands on the played string and holds the wrist seam through shifts", async () => {
  const model = await load("dom");
  const pose = rigDom(model, await load("musician-hand"));
  const neck = model.getObjectByName("DomBass")!;
  const score = new DomScore();
  const pitches = [28, 30, 31, 32, 33, 34, 37, 39, 40, 42, 43, 44, 45, 47, 48, 50, 53, 55, 57, 32, 37, 40, 44, 35];
  score.commit(pitches.map((n, i) => bass(n, i)), t => t * 0.4, 0.4);
  const digits = ["Index", "Middle", "Ring", "Little"];
  const lengths = [0.059, 0.065, 0.060, 0.054];
  for (const n of score.notes) {
    pose(score, n.time, n.time / 0.4);
    model.updateMatrixWorld(true);
    for (const side of ["L", "R"]) {
      const grip = model.getObjectByName("DomGrip" + side)!;
      const arm = model.getObjectByName("DomArm" + side) as SkinnedMesh;
      const elbow = arm.skeleton.bones[1];
      const hinge = grip.localToWorld(new Vector3(-0.138, side === "L" ? -0.053 : 0.053, -0.05).multiplyScalar(2.04));
      const length = elbow.getWorldPosition(new Vector3()).distanceTo(hinge);
      expect(length).toBeCloseTo(side === "L" ? 0.99 : 1.18, 2);
      const i = side === "L" ? n.finger : n.pluck;
      if (i < 0) continue;
      const joint = grip.getObjectByName(digits[i] + "3")!;
      const fingertip = () => neck.worldToLocal(joint.localToWorld(new Vector3(0, lengths[i], 0)));
      const { x, y, z } = fingertip();
      if (side === "L") expect(x).toBeCloseTo(fretX(n.fret), 2);
      const saddle = -0.592 + 0.012 * (3 - n.string);
      const spacing = 0.106 - 0.044 * (x - saddle) / (3.368 - saddle);
      expect(Math.abs(y - (n.string - 1.5) * spacing)).toBeLessThan(0.002);
      expect(z).toBeGreaterThan(0.21);
      expect(z).toBeLessThan(0.26);
      if (side === "R") {
        // Follow through by about one string spacing, above the strings.
        const time = n.time + 0.057;
        pose(score, time, time / 0.4);
        const tip = fingertip();
        expect(tip.y - y).toBeGreaterThan(0.75 * spacing);
        expect(tip.y - y).toBeLessThan(1.25 * spacing);
        expect(tip.z).toBeGreaterThan(0.225);
      }
    }
  }
});
