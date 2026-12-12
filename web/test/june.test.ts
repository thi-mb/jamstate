import { readFileSync } from "node:fs";
import { Vector3 } from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { describe, expect, it } from "vitest";
import { loadChart, type ChartJSON } from "../src/core/chart";
import { Engine } from "../src/core/engine";
import { DRUM } from "../src/core/groove";
import { Transport } from "../src/core/transport";
import { contacts } from "../src/ui/june-kit";
import { JuneScore } from "../src/ui/june-score";
import { rig } from "../src/ui/june-stage";
import nightShift from "../public/charts/night-shift.json";

const event = (note: number, start: number, vel = 92) => ({ part: "drums" as const, note, start, vel, dur: 0.1 });
const seconds = (t: number) => t;

async function loadRig() {
  const bytes = readFileSync("src/ui/art/june.glb");
  const { scene } = await new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, "");
  return { scene, pose: rig(scene) };
}

describe("June's live drum part", () => {
  it("uses the same onsets as the audio sink through count-in, swing and tempo changes", () => {
    const engine = new Engine(loadChart(nightShift as ChartJSON), { seed: 19, countIn: 1 });
    const score = new JuneScore();
    let now = 0;
    const sounded: number[] = [];
    const transport = new Transport(
      engine,
      { now: () => now },
      {
        play(e, time) {
          if (e.part !== "drums") return;
          expect(score.strokes.some((h) => DRUM[h.voice] === e.note && h.time === time)).toBe(true);
          sounded.push(time);
        },
        panic() {},
      },
      {
        onCommit(plan, start) {
          score.commit(plan.events, (offset) => transport.timeAt(start + offset));
        },
      },
      { startBar: 3 },
    );
    transport.start();
    engine.setTempo(87);
    for (; now < 20; now += 0.025) transport.tick();
    expect(sounded.length).toBeGreaterThan(32);
    expect(score.strokes.length).toBeLessThan(sounded.length);
    expect(transport.secondsPerBeat).toBeCloseTo(60 / 87);
  });

  it("keeps the windup across the bar line and ignores other parts", () => {
    const score = new JuneScore();
    score.commit([event(DRUM.hat, 3.7)], seconds);
    score.commit([event(DRUM.hat, -0.02), { ...event(42, 0.1), part: "bass" }], (t) => 4 + t);
    expect(score.hand("R", 3.83).lift).toBeGreaterThan(0);
    expect(score.hand("R", 3.98).lift).toBe(0);
    expect(score.strokes).toHaveLength(2);
    expect(score.hand("R", 40).settle).toBe(1);
  });

  it("separates hands, doubles layered hits, and gives the pedals independent events", () => {
    const score = new JuneScore();
    score.commit(
      [DRUM.kick, DRUM.snare, DRUM.ride, DRUM.pedalHat, DRUM.clap].map((n) => event(n, 0)),
      seconds,
    );
    expect(score.strokes.map((h) => h.hand)).toEqual([undefined, "L", "R", undefined, undefined]);
    expect(Object.keys(score.last(0))).toHaveLength(5);
    expect(score.last(-0.01)).toEqual({});
  });

  it("alternates a snare roll and lifts higher on accents", () => {
    const score = new JuneScore();
    score.commit(
      [0, 0.125, 0.25, 0.375].map((t) => event(DRUM.snare, t)),
      seconds,
    );
    expect(score.strokes.map((h) => h.hand)).toEqual(["L", "R", "L", "R"]);
    const lift = (vel: number) => {
      const single = new JuneScore();
      single.commit([event(DRUM.snare, 1, vel)], seconds);
      return single.hand("L", 0.86).lift;
    };
    expect(lift(113)).toBeGreaterThan(lift(30));
  });

  it.each([DRUM.hat, DRUM.openHat, DRUM.ride, DRUM.bell])("keeps cymbal %i in the right hand over the backbeat", (note) => {
    const score = new JuneScore();
    score.commit(
      [
        event(DRUM.snare, 0),
        event(note, 0.004),
        event(DRUM.snare, 0.12),
        event(note, 0.125),
        event(DRUM.stick, 0.25),
        event(note, 0.25),
      ],
      seconds,
    );
    expect(score.strokes.map((h) => h.hand)).toEqual(["L", "R", "L", "R", "L", "R"]);
  });

  it.each([DRUM.hat, DRUM.ride])("varies cymbal %i height with cadence and upcoming velocity", (note) => {
    function peak(interval: number, velocity: number) {
      const score = new JuneScore();
      score.commit([event(note, 0, 76), event(note, interval, velocity)], seconds);
      const heights = Array.from({ length: 101 }, (_, i) => score.hand("R", (interval * i) / 100).lift);
      expect(heights[0]).toBe(0);
      expect(heights[100]).toBeCloseTo(0);
      return Math.max(...heights);
    }
    expect(peak(0.125, 90)).toBeLessThan(peak(0.25, 90));
    expect(peak(0.25, 90)).toBeLessThan(peak(0.5, 90));
    expect(peak(0.25, 110)).toBeGreaterThan(peak(0.25, 55) * 1.5);
  });

  it("keeps palms down and clears the snare through the crossover, rebound and ride change", async () => {
    const { scene, pose } = await loadRig();
    const score = new JuneScore();
    score.commit(
      [
        event(DRUM.hat, 0),
        event(DRUM.snare, 0),
        event(DRUM.openHat, 0.25, 124),
        event(DRUM.hat, 0.5, 65),
        event(DRUM.snare, 0.5, 120),
        event(DRUM.ride, 1, 127),
        event(DRUM.bell, 1.5),
      ],
      seconds,
    );
    const right = scene.getObjectByName("LiveHandR")!;
    const left = scene.getObjectByName("LiveHandL")!;
    for (let i = 0; i <= 180; i++) {
      const time = i / 120;
      pose(score, time, time * 2);
      for (const hand of [left, right]) {
        const palm = new Vector3(0, 0, 1).applyQuaternion(hand.quaternion);
        expect(palm.y).toBeLessThan(-0.6);
      }
      if (time <= 0.5) expect(right.position.y - left.position.y).toBeGreaterThan(0.24);
    }
  });

  it("reaches the ride, tom fill, and chorus crash on Night Shift", async () => {
    const chart = loadChart(nightShift as ChartJSON);
    const engine = new Engine(chart, { seed: 4, countIn: 0 });
    const score = new JuneScore();
    const { scene, pose } = await loadRig();
    const seen = new Set();
    for (let i = 0; i <= 40; i++) {
      const plan = engine.nextBar()!;
      const time = (start: number) => ((4 * i + start) * 60) / plan.bpm;
      score.commit(plan.events, time);
      for (const hit of score.strokes) {
        if (hit.time < time(-0.1) || !hit.hand) continue;
        seen.add(hit.voice);
        pose(score, hit.time, (hit.time * plan.bpm) / 60, plan, false);
        const hand = scene.getObjectByName("LiveHand" + hit.hand)!;
        const tip = hand.localToWorld(new Vector3(0, 0.89, 0.042));
        expect(tip.distanceTo(contacts[hit.voice]), hit.voice + " " + hit.hand + " bar " + i).toBeLessThan(0.001);
      }
    }
    for (const voice of ["ride", "tomHi", "tomMid", "tomLo", "crash"]) expect(seen.has(voice), voice).toBe(true);
  });

  it("lands the actual exported hand tools on each surface", async () => {
    const { scene, pose } = await loadRig();
    const score = new JuneScore();
    score.commit(
      Object.values(DRUM).map((n, i) => event(n, i * 0.5)),
      seconds,
    );
    for (const hit of score.strokes) {
      if (!hit.hand) {
        expect(["kick", "pedalHat"]).toContain(hit.voice);
        continue;
      }
      pose(score, hit.time, hit.time * 2);
      const hand = scene.getObjectByName("LiveHand" + hit.hand)!;
      const tip = hand.localToWorld(new Vector3(0, 0.89, 0.042));
      expect(tip.distanceTo(contacts[hit.voice]), hit.voice).toBeLessThan(0.001);
    }
  });
});
