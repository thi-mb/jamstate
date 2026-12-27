import { PerspectiveCamera, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import nightShift from "../public/charts/night-shift.json";
import { loadChart, type ChartJSON } from "../src/core/chart";
import { Engine, type BarPlan } from "../src/core/engine";
import { DRUM } from "../src/core/groove";
import type { Part } from "../src/core/types";
import { BandChemistry } from "../src/ui/band-chemistry";
import { CameraScore, fixed, placeCamera } from "../src/ui/stage-camera";
import { focusBand } from "../src/ui/stage-lens";

const chart = loadChart(nightShift as ChartJSON);
const first = new Engine(chart, { countIn: 0, seed: 4 }).nextBar()!;
const quartet: Part[] = ["guitar", "drums", "bass", "chords"];
const audible = () => true;
function bar(i: number, overrides: Partial<BarPlan> = {}): BarPlan {
  return {
    ...first, barInSection: i, sectionBars: 16, bpm: 120, stingers: [],
    lineup: quartet, layers: quartet,
    events: quartet.map(part => ({ part, start: 0, vel: 85, dur: 0.2, note: part === "drums" ? DRUM.kick : 60 })),
    ...overrides,
  };
}

describe("Side B camera", () => {
  it("holds the musicians in focus through the full travel of the wide and paired shots", () => {
    const camera = new PerspectiveCamera(20, 16 / 9);
    // Face centers in the seated/standing playing poses, in stage units.
    const left = [new Vector3(-5.5, 5.4, 3.6), new Vector3(-2.3, 4.6, -1.1)];
    const right = [new Vector3(1.45, 6, 2.85), new Vector3(7.1, 4.85, 1)];
    for (const angle of ["wide", "left", "right"] as const) {
      for (const travel of [0, 0.5, 1]) {
        const distance = placeCamera(camera, { angle, travel });
        camera.updateMatrixWorld();
        const [focus, tolerance] = focusBand(angle, distance);
        const players = angle === "wide" ? [...left, ...right] : angle === "left" ? left : right;
        for (const face of players) {
          const z = -face.clone().applyMatrix4(camera.matrixWorldInverse).z;
          expect(Math.abs(z - focus)).toBeLessThan(tolerance);
        }
      }
    }
  });

  it("restores the original fixed lens, position and aim after a close-up", () => {
    const camera = new PerspectiveCamera(20, 16 / 9);
    const projection = camera.projectionMatrix.clone();
    placeCamera(camera, { angle: "keys", travel: 0.9 });
    expect(camera.projectionMatrix.equals(projection)).toBe(false);
    placeCamera(camera, fixed);
    expect(camera.projectionMatrix.equals(projection)).toBe(true);
    expect(camera.position.toArray()).toEqual([0, 10.9, 34.5]);
    const target = new Vector3(0, 3, 1).sub(camera.position).normalize();
    expect(camera.getWorldDirection(new Vector3()).distanceTo(target)).toBeLessThan(1e-6);
  });

  it("waits for the audible downbeat and moves by time even when frames are skipped", () => {
    const score = new CameraScore();
    score.commit(bar(0), 0, 4, 4);
    const before = score.sample("cinematic", 1.99, audible);
    score.commit(bar(1), 2, 4, 4);
    expect(score.sample("cinematic", 1.99, audible)).toEqual(before);
    expect(score.sample("cinematic", 2, audible)).toEqual({ angle: "left", travel: 0 });
    expect(score.sample("cinematic", 3, audible).travel).toBeGreaterThan(0);
    expect(score.sample("flow", 3, audible).angle).toBe("wide");
    expect(score.sample("fixed", 3, audible)).toEqual(fixed);
    score.commit(bar(2, { bpm: 96 }), 4, 4, 4);
    expect(score.sample("flow", 4, audible).angle).toBe("left");
    expect(score.sample("cinematic", 4, audible).angle).toBe("keys");
    score.commit(bar(3), 6.5, 4, 4);
    expect(score.sample("cinematic", 6, audible)).toEqual({ angle: "keys", travel: 0.5 });
    expect(score.sample("cinematic", 6.5, audible).angle).toBe("dom");
  });

  it("holds shots across quick bars and varies coverage between phrases", () => {
    const fast = new CameraScore();
    const regular = new CameraScore();
    const angles = new Set<string>();
    const lastCut = { cinematic: 0, flow: 0 };
    for (let i = 0; i < 16; i++) {
      fast.commit(bar(i, { bpm: 240 }), i, 4, 4);
      regular.commit(bar(i), 2 * i, 4, 4);
      for (const mode of ["cinematic", "flow"] as const) {
        if (fast.sample(mode, i, audible).angle === fast.sample(mode, i - 1, audible).angle) continue;
        expect(i - lastCut[mode]).toBeGreaterThanOrEqual(mode === "flow" ? 4 : 2);
        lastCut[mode] = i;
      }
      angles.add(regular.sample("cinematic", 2 * i, audible).angle);
    }
    expect(angles).toEqual(new Set(["wide", "left", "right", "keys", "strings", "kit", "frets", "miko", "dom", "toshi", "june"]));
  });

  it("frames a real exchange between Miko and Dom over the default pair", () => {
    const score = new CameraScore();
    const chemistry = new BandChemistry();
    for (let i = 0; i <= 2; i++) {
      const p = bar(i);
      if (i === 2) p.events.push(...p.events.filter(e => e.part === "bass" || e.part === "chords")
        .map(e => ({ ...e, start: 1.5 })));
      chemistry.commit(p, beat => 2 * i + beat * 0.5, 4);
      score.commit(p, 2 * i, 4, 4, chemistry);
    }
    expect(score.sample("flow", 4, audible).angle).toBe("right");
    expect(score.sample("cinematic", 4, audible).angle).toBe("right");
  });

  it("sets up June before a tagged fill or late tom and avoids a muted or absent musician", () => {
    for (const tagged of [false, true]) {
      const score = new CameraScore();
      score.commit(bar(0), 0, 4, 4);
      const p = bar(2);
      if (tagged) p.stingers.push("fill");
      else p.events.push({ part: "drums", note: DRUM.tomMid, vel: 88, start: 3.5, dur: 0.1 });
      score.commit(p, 4, 4, 4);
      expect(score.sample("cinematic", 4, audible).angle).toBe("kit");
      expect(score.sample("flow", 4, audible).angle).toBe("june");
      expect(score.sample("flow", 4.1, part => part !== "drums")).toEqual(fixed);
      score.commit(bar(3, { lineup: ["bass"] }), 6, 4, 4);
      expect(score.sample("flow", 6, audible).angle).toBe("dom");
    }
  });

  it("follows a trading solo then settles for the player's turn", () => {
    const score = new CameraScore();
    for (let i = 0; i < 4; i++) {
      score.commit(bar(i, { trading: true, solo: { part: "bass", bar: i, of: 4 } }), 2 * i, 4, 4);
      expect(score.sample("flow", 2 * i, audible).angle).toBe("dom");
      expect(score.sample("cinematic", 2 * i, audible).angle).toBe(i < 2 ? "dom" : "strings");
    }
    score.commit(bar(4, { trading: true, solo: null }), 8, 4, 4);
    expect(score.sample("flow", 9, audible)).toEqual(fixed);
    expect(score.sample("cinematic", 9, audible)).toEqual(fixed);
  });

  it.each<Partial<BarPlan>>([
    { liveHarmony: true }, { kind: "ending" }, { kind: "count_in" }, { events: [] },
  ])("holds the wide shot for %j", state => {
    const score = new CameraScore();
    score.commit(bar(0, { lineup: ["chords"] }), 0, 4, 4);
    score.commit(bar(1, state), 2, 4, 4);
    expect(score.sample("flow", 3, audible)).toEqual(fixed);
    expect(score.sample("cinematic", 3, audible)).toEqual(fixed);
  });
});
