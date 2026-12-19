import { readFileSync } from "node:fs";
import { Quaternion, Raycaster, Vector3 } from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { describe, expect, it } from "vitest";
import { loadChart, type ChartJSON } from "../src/core/chart";
import { Engine, type BarPlan } from "../src/core/engine";
import { getGenre } from "../src/core/genres";
import { DRUM } from "../src/core/groove";
import { BandChemistry } from "../src/ui/band-chemistry";
import { DomScore } from "../src/ui/dom-score";
import { rigDom } from "../src/ui/dom-stage";
import { JuneScore } from "../src/ui/june-score";
import { rig } from "../src/ui/june-stage";
import { contacts } from "../src/ui/june-kit";
import nightShift from "../public/charts/night-shift.json";

const chart = loadChart(nightShift as ChartJSON);
const bar = new Engine(chart, { seed: 4, countIn: 0 }).nextBar()!;
const clock = (start: number) => (beat: number) => start + beat * 0.5;
const together = (beats: number[]): BarPlan => ({
  ...bar,
  events: beats.flatMap(start => [
    { part: "bass", note: 34, vel: 90, start, dur: 0.25 },
    { part: "drums", note: DRUM.kick, vel: 90, start: start + 0.02, dur: 0.1 },
  ]),
});
const pocket = together([0, 0.75, 1.5, 3]);
const fill = together([0, 2]);
fill.events.push(
  { part: "drums", note: DRUM.tomHi, vel: 90, start: 3, dur: 0.1 },
  { part: "drums", note: DRUM.tomLo, vel: 90, start: 3.75, dur: 0.1 },
);
const idle = new BandChemistry().sample(0);

describe("June and Dom", () => {
  it("lets June notice a syncopated lock first and gives the exchange room to breathe", () => {
    const pair = new BandChemistry();
    pair.commit(pocket, clock(0), 4);
    expect(pair.sample(0.75)).toEqual(idle);
    expect(pair.sample(1).june.look).toBeGreaterThan(0.4);
    expect(pair.sample(1).dom.look).toBe(0);
    expect(pair.sample(1.29).june.nod).toBe(1);
    const answer = pair.sample(1.56);
    expect(answer.dom.nod).toBeGreaterThan(0.8);
    expect(answer.june.look).toBe(1);
    pair.commit(pocket, clock(2), 4);
    expect(pair.sample(3.56)).toEqual(idle);
    expect(pair.sample(1.56)).toEqual(answer);
    pair.commit(pocket, clock(10), 4);
    expect(pair.sample(11.56)).toEqual(answer);
    expect(pair.sample(20)).toEqual(idle);
  });

  it("ignores count-ins, missing bandmates, ghost notes, straight walking and missed kicks", () => {
    const cases: BarPlan[] = [
      { ...pocket, kind: "count_in" },
      { ...fill, lineup: ["drums"] },
      { ...pocket, events: pocket.events.map(e => e.part === "bass" ? { ...e, vel: 30 } : e) },
      together([0, 1, 2, 3]),
      { ...pocket, events: pocket.events.map(e => e.part === "bass" ? { ...e, start: e.start + 0.2 } : e) },
    ];
    for (const plan of cases) {
      const pair = new BandChemistry();
      pair.commit(plan, clock(0), 4);
      for (let frame = 0; frame < 40; frame++) expect(pair.sample(frame / 10)).toEqual(idle);
    }
  });

  it("lets Dom catch a played tom fill before the last hit, even without a stinger tag", () => {
    const pair = new BandChemistry();
    pair.commit(fill, clock(0), 4);
    pair.commit(together([0, 2]), clock(2), 4);
    expect(pair.sample(1.5)).toEqual(idle);
    expect(pair.sample(1.85).dom.look).toBeGreaterThan(0.6);
    expect(pair.sample(1.85).june.look).toBe(0);
    expect(pair.sample(2.4).dom.grin).toBe(1);
    expect(pair.sample(2.4).june.look).toBeGreaterThan(0.8);
  });

  it.each(["drums_only", "drums_break"] as const)("cues the return from %s in the previous bar's tempo", cue => {
    const engine = new Engine(chart, { countIn: 0, seed: 4 });
    engine.cue(cue);
    const pair = new BandChemistry();
    for (let i = 0; i < 4; i++) pair.commit(engine.nextBar()!, clock(i * 2), 4);
    const back = engine.nextBar()!;
    expect(back.layers).toEqual(expect.arrayContaining(["drums", "bass"]));
    pair.commit(back, t => 8 + t * (t < 0 ? 0.5 : 0.25), 4);
    expect(pair.sample(7.5)).toEqual(idle);
    expect(pair.sample(7.65).june.look).toBeGreaterThan(0.3);
    expect(pair.sample(7.65).dom.look).toBe(0);
    expect(pair.sample(8).dom.look).toBeGreaterThan(0.7);
    expect(pair.sample(8).june.look).toBe(1);
  });

  it.each(["funk", "blues-rock"])("shares the last hit of a %s ending, including a roll", genre => {
    const engine = new Engine(chart, { countIn: 0, genre: getGenre(genre) });
    engine.cue("end_song");
    let last = engine.nextBar()!;
    while (last.kind !== "ending") last = engine.nextBar()!;
    const pair = new BandChemistry();
    pair.commit(last, clock(0), 4);
    const crashes = last.events.filter(e => e.part === "drums" && e.note === DRUM.crash);
    const hit = 0.5 * Math.max(...crashes.map(e => e.start));
    expect(pair.sample(hit - 0.5)).toEqual(idle);
    expect(pair.sample(hit + 0.4).dom.grin).toBe(1);
    expect(pair.sample(hit + 0.4).june.look).toBe(1);
    expect(pair.sample(hit + 2)).toEqual(idle);
  });
});

function comping(starts: number[]): BarPlan {
  const plan = together(starts);
  for (const start of starts) {
    for (const [i, note] of [53, 57, 60, 64].entries()) {
      plan.events.push({ part: "chords", note, start: start + 0.01 * i, dur: 0.5, vel: 80 });
    }
  }
  return { ...plan, lineup: ["drums", "bass", "chords"], layers: ["drums", "bass", "chords"] };
}

describe("Miko's exchanges", () => {
  it("lets Miko lead and Dom answer a shared accent, even without a drummer", () => {
    const band = new BandChemistry();
    const part = comping([0, 1.5]);
    band.commit({ ...part, lineup: ["chords", "bass"] }, clock(0), 4);
    expect(band.sample(0.95).miko.target).toBe("bass");
    expect(band.sample(0.95).dom).toEqual(idle.dom);
    const exchange = band.sample(1.49);
    expect(exchange.miko.grin).toBe(1);
    expect(exchange.dom).toMatchObject({ target: "chords", grin: 1 });
    expect(exchange.june).toEqual(idle.june);
    expect(band.sample(1.49, p => p !== "bass")).toEqual(idle);
    expect(band.sample(1.49, p => p !== "chords")).toEqual(idle);
    band.commit(part, clock(2), 4);
    expect(band.sample(3.49)).toEqual(idle);
    expect(band.sample(1.49)).toEqual(exchange);
  });

  it("ignores a single rolled chord, straight pulses, missing notes and count-ins", () => {
    const roll = comping([0.75, 2.5]);
    const cases: BarPlan[] = [
      comping([0.75]), comping([0, 1]), { ...roll, kind: "count_in" },
      { ...roll, lineup: ["drums", "bass"] },
      { ...roll, events: roll.events.filter(e => e.part !== "bass" || e.start === 0.75) },
      { ...roll, events: roll.events.map(e => e.part === "chords" ? { ...e, vel: 25 } : e) },
    ];
    for (const plan of cases) {
      const band = new BandChemistry();
      band.commit(plan, clock(0), 4);
      for (let i = 0; i <= 30; i++) expect(band.sample(i / 10)).toEqual(idle);
    }
  });

  it("lets June catch Miko's eye before a section boundary and leaves the next one free", () => {
    const band = new BandChemistry();
    const change = { ...comping([0, 2]), barInSection: 3, sectionBars: 4 };
    band.commit(change, clock(0), 4);
    expect(band.sample(1.3).june.target).toBe("chords");
    expect(band.sample(1.3).miko).toEqual(idle.miko);
    expect(band.sample(1.9).miko.target).toBe("drums");
    expect(band.sample(1.9).dom).toEqual(idle.dom);
    expect(band.sample(2.04).miko.nod).toBe(1);
    band.commit(change, clock(8), 4);
    expect(band.sample(9.9)).toEqual(idle);
  });

  it("brings all three in on the final crash after a held tonic", () => {
    const ending = comping([0, 4]);
    ending.events.push({ part: "drums", note: DRUM.crash, vel: 116, start: 7, dur: 1 });
    const band = new BandChemistry();
    band.commit({ ...ending, kind: "ending" }, clock(0), 4);
    expect(band.sample(2)).toEqual(idle);
    const last = band.sample(3.48);
    expect(last.toshi).toEqual(idle.toshi);
    for (const member of [last.june, last.dom, last.miko]) expect(member.look).toBeGreaterThan(0.85);
    expect(band.sample(3.54).dom.nod).toBe(1);
    expect(band.sample(3.64).miko.nod).toBe(1);
    expect(band.sample(3.76).june.nod).toBe(1);
    expect(band.sample(5)).toEqual(idle);
  });
});

describe("Toshi's exchanges", () => {
  it.each(["drums", "chords", "bass"] as const)("trades a nod with %s on two shared attacks", partner => {
    const band = new BandChemistry();
    const plan: BarPlan = {
      ...bar, lineup: ["guitar", partner], layers: ["guitar", partner],
      events: [0.5, 1.5].flatMap(start => [
        { part: partner, note: partner === "drums" ? DRUM.snare : 52, vel: 85, start, dur: 0.2 },
        ...[64, 60, 55].map((note, i) => ({ part: "guitar" as const, note, vel: 85, start: start + i * 0.01, dur: 0.2 })),
      ]),
    };
    const who = { drums: "june", chords: "miko", bass: "dom" } as const;
    band.commit(plan, clock(0), 4);
    expect(band.sample(0.7)).toEqual(idle);
    expect(band.sample(0.95).toshi.target).toBe(partner);
    expect(band.sample(0.95)[who[partner]]).toEqual(idle[who[partner]]);
    expect(band.sample(1.49)[who[partner]].target).toBe("guitar");
    expect(band.sample(1.49, p => p !== "guitar")).toEqual(idle);
    expect(band.sample(1.49, p => p !== partner)).toEqual(idle);
    band.commit(plan, clock(2), 4);
    expect(band.sample(3.49)).toEqual(idle);
  });

  it("lets Toshi and June finish as a duo when the other seats are empty", () => {
    const band = new BandChemistry();
    band.commit({ ...bar, kind: "ending", lineup: ["drums", "guitar"], events: [
      { part: "guitar", note: 64, vel: 88, start: 4, dur: 1 },
      { part: "drums", note: DRUM.crash, vel: 98, start: 4, dur: 1 },
    ] }, clock(0), 4);
    const last = band.sample(2.26);
    expect(last.toshi.target).toBe("drums");
    expect(last.june.target).toBe("guitar");
    expect(last.miko).toEqual(idle.miko);
    expect(last.dom).toEqual(idle.dom);
  });
});

async function model(name: string) {
  const bytes = readFileSync(`src/ui/art/${name}.glb`);
  return (await new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, "")).scene;
}

it("turns both exported heads smoothly across a fill without moving June's stick off the tom", async () => {
  const [june, dom, hands] = await Promise.all(["june", "dom", "musician-hand"].map(model));
  const drummer = rig(june, hands), bassist = rigDom(dom, hands);
  const drums = new JuneScore(), bass = new DomScore(), pair = new BandChemistry();
  const heads = [june.getObjectByName("LiveHead")!, dom.getObjectByName("DomHead")!];
  const previous = heads.map(() => new Quaternion());
  const mouth = dom.getObjectByName("DomGrin")!;
  const hand = june.getObjectByName("LiveHandR")!;
  const peak = [0, 0];
  for (let frame = 0; frame < 240; frame++) {
    const now = frame / 60;
    if (frame === 0 || frame === 85) {
      const plan = frame === 0 ? fill : together([0, 1, 2, 3]);
      const start = frame === 0 ? 0 : 2;
      pair.commit(plan, clock(start), 4);
      drums.commit(plan.events, clock(start));
      drums.expression.commit(plan, start * 2, 4);
      bass.commit(plan.events, clock(start), 0.5);
    }
    const exchange = pair.sample(now);
    drummer(drums, now, now * 2, bar, false, exchange.june);
    bassist(bass, now, now * 2, bar, exchange.dom);
    heads.forEach((head, i) => {
      const q = head.getWorldQuaternion(new Quaternion());
      if (frame) peak[i] = Math.max(peak[i], previous[i].angleTo(q));
      previous[i].copy(q);
    });
    if (frame === 90) {
      const tip = hand.localToWorld(new Vector3(0, 0.89, 0.042));
      expect(tip.distanceTo(contacts.tomHi)).toBeLessThan(0.001);
    }
    if (frame === 150) {
      expect(heads[0].getWorldDirection(new Vector3()).x).toBeGreaterThan(0.25);
      expect(heads[1].getWorldDirection(new Vector3()).x).toBeLessThan(-0.5);
      expect(mouth.scale.x).toBeGreaterThan(1.1);
    }
  }
  for (const step of peak) expect(step).toBeLessThan(0.07);
  expect(mouth.scale.x).toBeCloseTo(1, 3);
});

it.each(["June", "Miko"])("keeps Dom's beard in front of the collar as he turns to %s", async who => {
  const [dom, hands] = await Promise.all(["dom", "musician-hand"].map(model));
  const pose = rigDom(dom, hands);
  const head = dom.getObjectByName("DomHead")!;
  const shirt = dom.getObjectByName("DomBody")!;
  const pair = new BandChemistry();
  pair.commit(who === "June" ? fill : comping([0, 2.5]), clock(0), 4);
  // Sight lines from the slightly elevated stage camera to the lower
  // scallops of the beard. The shirt must never cut across these points.
  const view = new Vector3(0, -0.37, -1).normalize();
  const ray = new Raycaster();
  const chin = [new Vector3(-0.12, -0.52, 0.59), new Vector3(0, -0.6, 0.59), new Vector3(0.11, -0.55, 0.59)];
  for (const phase of [0, 1, 2, 3]) {
    const bass = new DomScore();
    let turned = false;
    for (let frame = 0; frame <= 24; frame++) {
      const now = 1.5 + frame / 15;
      pose(bass, now, 2 * now + phase, bar, pair.sample(now).dom);
      dom.updateMatrixWorld(true);
      const yaw = head.getWorldDirection(new Vector3()).x;
      if (who === "June" ? yaw < -0.5 : yaw > 0.5) turned = true;
      for (const point of chin) {
        ray.set(head.localToWorld(point.clone()).addScaledVector(view, -3), view);
        const first = ray.intersectObjects([head, shirt], false)[0];
        expect(first?.object.name, `phase ${phase}, frame ${frame}`).toBe("DomHead");
      }
    }
    expect(turned).toBe(true);
  }
});

it("lets Dom look up a little after June hears the player release a phrase and resets on stop", async () => {
  const [dom, hands] = await Promise.all(["dom", "musician-hand"].map(model));
  const bassist = rigDom(dom, hands);
  const face = new JuneScore().expression;
  const bass = new DomScore();
  const head = dom.getObjectByName("DomHead")!;
  const mouth = dom.getObjectByName("DomGrin")!;
  for (const beat of [0, 0.5, 1]) {
    face.note(beat, 60, 90);
    face.note(beat + 0.25, 60, 0);
  }
  for (let frame = 0; frame <= 90; frame++) {
    const beat = frame / 30;
    const { reply } = face.sample(beat);
    bassist(bass, frame / 60, beat, bar, undefined, reply);
    if (frame === 56) expect(mouth.scale.x).toBe(1);
    if (frame === 70) {
      expect(reply).toBe(1);
      expect(mouth.scale.x).toBeLessThan(1.04);
    }
  }
  expect(head.getWorldDirection(new Vector3()).y).toBeGreaterThan(0.18);
  expect(mouth.scale.x).toBeGreaterThan(1.1);
  bassist(new DomScore(), 0, 0);
  expect(mouth.scale.x).toBe(1);
});
