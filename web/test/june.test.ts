import { readFileSync } from "node:fs";
import { type Object3D, Box3, Raycaster, Scene, Line3, Mesh, MeshBasicMaterial, Quaternion, SkinnedMesh, Vector3 } from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { describe, expect, it } from "vitest";
import { loadChart, type ChartJSON } from "../src/core/chart";
import { Engine } from "../src/core/engine";
import { DRUM } from "../src/core/groove";
import { Transport } from "../src/core/transport";
import { buildKit, contacts } from "../src/ui/june-kit";
import { JuneScore } from "../src/ui/june-score";
import { fingers, musicianHand } from "../src/ui/musician-hand";
import { rig } from "../src/ui/june-stage";
import nightShift from "../public/charts/night-shift.json";

const event = (note: number, start: number, vel = 92) => ({ part: "drums" as const, note, start, vel, dur: 0.1 });
const seconds = (t: number) => t;

async function model(name: string) {
  const bytes = readFileSync(`src/ui/art/${name}.glb`);
  const { scene } = await new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, "");
  return scene;
}

async function loadRig() {
  const scene = await model("june");
  return { scene, pose: rig(scene, await model("musician-hand")) };
}

function surfaceHeight(mesh: Object3D, point: Vector3) {
  const ray = new Raycaster(new Vector3(point.x, 6, point.z), new Vector3(0, -1, 0));
  return ray.intersectObject(mesh)[0]?.point.y;
}

describe("June's kit", () => {
  it("keeps the tilted rack toms above the kick and the floor tom beside the snare", () => {
    const scene = new Scene();
    buildKit(scene);
    const kick = scene.getObjectByName("kick")!;
    const snare = scene.getObjectByName("snare")!;
    const floor = scene.getObjectByName("tomLo")!;
    for (const key of ["tomHi", "tomMid"]) {
      const rack = scene.getObjectByName(key)!;
      expect(rack.position.z).toBeGreaterThan(snare.position.z);
      expect(rack.position.z).toBeGreaterThan(floor.position.z);
      expect(new Box3().setFromObject(rack, true).min.y).toBeGreaterThan(new Box3().setFromObject(kick, true).max.y);
    }
  });

  it("lands on the near bow and dips that side on impact", () => {
    const scene = new Scene();
    const play = buildKit(scene);
    const ride = scene.getObjectByName("ride")!;
    scene.updateMatrixWorld(true);
    const bow = ride.worldToLocal(contacts.ride.clone());
    expect(bow.x).toBeGreaterThan(0);
    expect(bow.z).toBeLessThan(0);
    expect(Math.hypot(bow.x, bow.z)).toBeCloseTo(0.45, 2);
    for (const voice of ["ride", "bell", "crash", "hat"] as const) {
      const mesh = scene.getObjectByName(voice === "bell" ? "ride" : voice)!;
      expect(surfaceHeight(mesh, contacts[voice])).toBeCloseTo(contacts[voice].y, 3);
    }
    const hit = { ride: { voice: "ride" as const, time: 0, force: 1 } };
    play(hit, 0.04);
    expect(ride.localToWorld(bow.clone()).y).toBeLessThan(contacts.ride.y);
    play(hit, 3);
    expect(ride.localToWorld(bow.clone()).distanceTo(contacts.ride)).toBeLessThan(0.001);
  });
});

describe("Musician hands", () => {
  it("deforms each fingertip independently and returns to the open pose", async () => {
    const template = await model("musician-hand");
    const material = new MeshBasicMaterial();
    const left = musicianHand(template, "L", material);
    const right = musicianHand(template, "R", material);
    const skin = left.model.getObjectByName("Hand") as SkinnedMesh;
    const other = right.model.getObjectByName("Hand") as SkinnedMesh;
    const { skinIndex, skinWeight } = skin.geometry.attributes;
    const tips = fingers.map((name) => {
      const joint = skin.skeleton.bones.findIndex((b) => b.name === name + "3");
      expect(joint).toBeGreaterThan(0);
      expect(skin.skeleton.bones[joint]).not.toBe(other.skeleton.bones[joint]);
      for (let i = 0; i < skinIndex.count; i++) {
        if (skinIndex.getX(i) === joint && skinWeight.getX(i) > 0.999) return i;
      }
      throw new Error("No skinned tip for " + name);
    });
    function positions() {
      left.model.updateMatrixWorld(true);
      return tips.map((i) => skin.getVertexPosition(i, new Vector3()));
    }
    const open = positions();
    for (const [i, name] of fingers.entries()) {
      left.pose(name, 35, 40, 15, 5);
      positions().forEach((p, j) => {
        if (i === j) expect(p.distanceTo(open[j])).toBeGreaterThan(0.08);
        else expect(p.distanceTo(open[j])).toBeLessThan(0.00001);
      });
      left.pose(name, 0, 0, 0);
      expect(positions()[i].distanceTo(open[i])).toBeLessThan(0.00001);
    }
  });

  it.each([true, false])("keeps the pinch steady and releases the trailing fingers on rebound (brushes %s)", async (brushes) => {
    const { scene, pose } = await loadRig();
    const score = new JuneScore();
    score.commit([event(DRUM.hat, 0), event(DRUM.hat, 0.32, 120)], seconds);
    const hand = scene.getObjectByName("LiveHandR")!;
    const curls = () => fingers.map((name) => hand.getObjectByName(name + "1")!.quaternion.clone());
    pose(score, 0, 0, undefined, brushes);
    const grip = curls();
    pose(score, 0.17, 0.34, undefined, brushes);
    const [thumb, index, middle, ring, little] = curls().map((q, i) => q.angleTo(grip[i]));
    expect(thumb).toBeLessThan(0.00001);
    expect(index).toBeLessThan(0.00001);
    expect(middle).toBeGreaterThan(0.01);
    expect(ring).toBeGreaterThan(middle);
    expect(little).toBeGreaterThan(ring);
    pose(score, 0.32, 0.64, undefined, brushes);
    curls().forEach((q, i) => expect(q.angleTo(grip[i])).toBeLessThan(0.00001));
  });
});

describe("June listening to the player", () => {
  const plan = new Engine(loadChart(nightShift as ChartJSON), { seed: 9, countIn: 0 }).nextBar()!;
  function phrase(shift = 0, vel = 95) {
    const score = new JuneScore();
    const events = [0, 0.66, 1, 1.66, 2].map((beat) => event(DRUM.hat, beat));
    score.expression.commit({ ...plan, events }, 0, 4);
    for (const { start } of events) {
      score.expression.note(start + shift, 60, vel);
      score.expression.note(start + shift + 0.18, 60, 0);
    }
    return score;
  }

  it("only reacts to sounded notes and rewards locking in with swung drums", () => {
    const face = phrase().expression;
    expect(face.sample(-0.1).listen).toBe(0);
    expect(face.sample(0.6).listen).toBe(1);
    expect(face.sample(0.99).pocket).toBe(0);
    expect(face.sample(1.5).pocket).toBe(1);
    expect(face.sample(2.5).groove).toBe(1);
    expect(phrase(0.15).expression.sample(2.5).pocket).toBe(0);
    expect(phrase(0, 45).expression.sample(2.5).groove).toBe(0);
    // Rendering a previous beat after a seek doesn't carry a later reaction.
    expect(face.sample(0.6)).toEqual(phrase().expression.sample(0.6));
  });

  it("saves Miko's answer for a released phrase that found the pocket", () => {
    const face = phrase().expression;
    face.note(2.5, 70, 90);
    expect(face.sample(4).pocketReply).toBe(0);
    face.note(4, 70, 0);
    expect(face.sample(5.2).pocketReply).toBe(1);
    expect(phrase(0.15).expression.sample(3.5)).toMatchObject({ reply: 1, pocketReply: 0 });
    expect(face.sample(7).pocketReply).toBe(0);
  });

  it("waits for release and eases the nod away as the player comes back", () => {
    const face = phrase().expression;
    face.note(2.5, 70, 90);
    expect(face.sample(4).reply).toBe(0);
    face.note(4, 70, 0);
    expect(face.sample(5.2).reply).toBe(1);
    face.note(5.2, 65, 90);
    expect(face.sample(5.2).reply).toBe(1);
    expect(face.sample(5.7).reply).toBe(0);
    face.note(6, 65, 0);
    expect(face.sample(9).quiet).toBe(1);
    expect(face.sample(12).quiet).toBe(0);
  });

  it("doesn't mistake count-in notes or one strummed chord for a phrase", () => {
    const face = new JuneScore().expression;
    face.commit({ ...plan, kind: "count_in" }, 0, 4);
    face.note(1, 50, 95);
    expect(face.sample(1.5).listen).toBe(0);
    for (const [i, note] of [60, 64, 67, 71].entries()) {
      face.note(4 + 0.03 * i, note, 96);
      face.note(5, note, 0);
    }
    expect(face.sample(4.6).listen).toBe(1);
    expect(face.sample(6.2).reply).toBe(0);
  });

  it("looks up before a fill, leans into it and releases across the bar line", () => {
    const face = new JuneScore().expression;
    face.commit({ ...plan, stingers: ["riser", "fill"] }, 0, 4);
    face.commit(plan, 4, 4);
    expect(face.sample(1).cue).toBe(0);
    expect(face.sample(3).cue).toBe(1);
    expect(face.sample(3.5)).toMatchObject({ tension: 1, fill: 1, release: 0 });
    expect(face.sample(4.3)).toMatchObject({ fill: 0, release: 1 });
  });

  it("keeps the head moving continuously out of count-in, through feel changes and a late attack", async () => {
    const { scene, pose } = await loadRig();
    const head = scene.getObjectByName("LiveHead")!;
    const score = new JuneScore();
    const count = { ...plan, kind: "count_in" as const, level: 1 };
    const loud = { ...plan, level: 3, feel: "double_time" as const };
    const quiet = { ...plan, level: 0, feel: "half_time" as const };
    score.expression.commit(count, 0, 4);
    score.expression.commit(loud, 4, 4);
    score.expression.commit(quiet, 8, 4);
    const rotation = new Quaternion();
    const last = new Quaternion();
    const position = new Vector3();
    const lastPosition = new Vector3();
    for (let frame = -3; frame <= 300; frame++) {
      const beat = frame / 30;
      // The input device reports the attack 200 ms after the player sounded it.
      if (frame === 162) score.expression.note(5, 60, 90);
      pose(score, 1 + frame / 60, beat, beat < 0 ? undefined : beat < 4 ? count : beat < 8 ? loud : quiet);
      head.getWorldQuaternion(rotation);
      head.getWorldPosition(position);
      if (frame > -3) {
        expect(rotation.angleTo(last), "rotation at " + beat).toBeLessThan(0.06);
        expect(position.distanceTo(lastPosition), "travel at " + beat).toBeLessThan(0.045);
      }
      last.copy(rotation);
      lastPosition.copy(position);
    }
  });

  it("eases into eye contact at the same speed at different frame rates and resets on seek", async () => {
    const { scene, pose } = await loadRig();
    const head = scene.getObjectByName("LiveHead")!;
    const run = (fps: number) => {
      const score = new JuneScore();
      pose(score, 1, 2, plan);
      const initial = head.getWorldQuaternion(new Quaternion());
      score.expression.note(1.5, 60, 92);
      for (let i = 1; i <= fps / 10; i++) pose(score, 1 + i / fps, 2 + (2 * i) / fps, plan);
      const halfway = head.getWorldQuaternion(new Quaternion());
      expect(halfway.angleTo(initial)).toBeGreaterThan(0.07);
      pose(score, 0.5, 1, plan);
      const reset = head.getWorldQuaternion(new Quaternion());
      pose(new JuneScore(), 0.5, 1, plan);
      expect(reset.angleTo(head.getWorldQuaternion(new Quaternion()))).toBeLessThan(1e-6);
      return halfway;
    };
    expect(run(30).angleTo(run(120))).toBeLessThan(0.005);
  });

  it("changes the face on the rig while the stick still hits its target, then resets", async () => {
    const { scene, pose } = await loadRig();
    const score = phrase();
    score.commit([event(DRUM.hat, 1.25)], seconds);
    const eye = scene.getObjectByName("LiveEyeL")!;
    const smile = scene.getObjectByName("LiveSmile") as Mesh;
    const lip = smile.geometry.getAttribute("position");
    const initial = Array.from(lip.array);
    pose(score, 1.25, 2.5, plan, false);
    expect(eye.visible).toBe(false);
    expect(Array.from(lip.array)).not.toEqual(initial);
    const hand = scene.getObjectByName("LiveHandR")!;
    expect(hand.localToWorld(new Vector3(0, 0.89, 0.042)).distanceTo(contacts.hat)).toBeLessThan(0.001);
    pose(new JuneScore(), 0, 0);
    expect(eye.visible).toBe(true);
    expect(Array.from(lip.array)).toEqual(initial);
  });
});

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

  it("rolls the snare grip partway and brings the ride thumb on top", async () => {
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
    // Direction from the stick to a hand bone, around the stick.
    function around(hand: Object3D, name: string) {
      const stick = new Vector3(0, 1, 0).applyQuaternion(hand.quaternion);
      const bone = hand.getObjectByName(name)!.getWorldPosition(new Vector3());
      const offset = bone.sub(hand.localToWorld(new Vector3(0, 0, 0.042)));
      return offset.addScaledVector(stick, -offset.dot(stick)).normalize();
    }
    for (let i = 0; i <= 180; i++) {
      const time = i / 120;
      pose(score, time, time * 2);
      for (const hand of time <= 0.5 ? [left, right] : [left]) {
        const palm = new Vector3(0, 0, 1).applyQuaternion(hand.quaternion);
        expect(palm.y).toBeLessThan(-0.6);
      }
      if (time <= 0.5) {
        expect(right.position.y - left.position.y).toBeGreaterThan(0.24);
        const thumb = around(left, "Thumb2");
        expect(thumb.y).toBeGreaterThan(0.25);
        expect(thumb.y).toBeLessThan(0.65);
      }
      if (time === 1 || time === 1.5) {
        // The thumb rides on top and the back of the hand faces out, away from her body.
        expect(around(right, "Thumb2").y).toBeGreaterThan(0.8);
        const knuckles = around(right, "Middle1");
        expect(Math.abs(knuckles.y)).toBeLessThan(0.35);
        expect(knuckles.x).toBeLessThan(-0.5);
      }
    }
  });

  it.each([DRUM.ride, DRUM.bell])("carries the wrist in line with the forearm through cymbal %i rebounds", async (note) => {
    const { scene, pose } = await loadRig();
    const score = new JuneScore();
    score.commit([event(DRUM.hat, 0), event(note, 0.5, 67), event(note, 1, 120), event(DRUM.hat, 1.5)], seconds);
    const shoulder = scene.getObjectByName("LiveUpperR")!;
    const elbow = scene.getObjectByName("LiveLowerR")!;
    const wrist = scene.getObjectByName("LiveWristR")!;
    const hand = scene.getObjectByName("LiveHandR")!;
    const length = elbow.position.distanceTo(wrist.position);
    const surface = contacts[note === DRUM.ride ? "ride" : "bell"];
    let gripMin = Infinity,
      gripMax = -Infinity,
      lift = 0;
    const lastElbow = elbow.position.clone();
    const wristEnd = hand.position.clone().sub(wrist.position);
    for (let i = 0; i <= 180; i++) {
      const time = i / 120;
      pose(score, time, time * 2, undefined, false);
      // No sudden elbow flip as the stick crosses between cymbals.
      if (i > 0) expect(elbow.position.distanceTo(lastElbow)).toBeLessThan(0.15);
      lastElbow.copy(elbow.position);
      const arm = wrist.position.clone().sub(elbow.position);
      expect(arm.length()).toBeCloseTo(length, 5);
      // Check both directions of the crossover, including the frames
      // between hits where the butt can sweep through the wrist.
      const heel = wrist.localToWorld(wristEnd.clone());
      const butt = hand.localToWorld(new Vector3(0, -0.26, 0.042));
      for (const end of [elbow.position, heel]) {
        const nearest = new Line3(wrist.position, end).closestPointToPoint(butt, true, new Vector3());
        expect(nearest.distanceTo(butt)).toBeGreaterThan(0.12);
      }
      if (time < 0.5 || time > 1) continue;
      // The elbow stays outside the shoulder and behind the wrist.
      expect(elbow.position.x).toBeLessThan(shoulder.position.x - 0.3);
      expect(elbow.position.z).toBeLessThan(wrist.position.z - 0.08);
      // Measure the visible bend to the grip, independent of local bone axes.
      const grip = hand.position.clone().sub(wrist.position);
      expect(arm.angleTo(grip)).toBeLessThan(Math.PI / 6);
      const tip = hand.localToWorld(new Vector3(0, 0.89, 0.042));
      if (time === 0.5 || time === 1) expect(tip.distanceTo(surface)).toBeLessThan(0.001);
      gripMin = Math.min(gripMin, hand.position.y);
      gripMax = Math.max(gripMax, hand.position.y);
      lift = Math.max(lift, tip.y - surface.y);
    }
    expect(lift).toBeGreaterThan(0.3);
    expect(gripMax - gripMin).toBeLessThan(0.35 * lift);
  });

  it("clears the ride during a quiet floor tom fill in both directions", async () => {
    const { scene, pose } = await loadRig();
    const score = new JuneScore();
    const kit = new Scene();
    buildKit(kit);
    kit.updateMatrixWorld(true);
    const ride = kit.getObjectByName("ride")!;
    score.commit([event(DRUM.tomLo, 0, 40), event(DRUM.ride, 0.45, 40), event(DRUM.tomLo, 0.9, 40)], seconds);
    const hand = scene.getObjectByName("LiveHandR")!;
    for (let i = 0; i <= 108; i++) {
      const time = i / 120;
      pose(score, time, time * 2, undefined, false);
      const tip = hand.localToWorld(new Vector3(0, 0.89, 0.042));
      const metal = surfaceHeight(ride, tip);
      if (metal !== undefined) expect(tip.y, String(time)).toBeGreaterThanOrEqual(metal - 0.001);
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
        const wrist = scene.getObjectByName("LiveWrist" + hit.hand)!;
        const elbow = scene.getObjectByName("LiveLower" + hit.hand)!;
        const butt = hand.localToWorld(new Vector3(0, -0.26, 0.042));
        const forearm = new Line3(wrist.position, elbow.position);
        const nearest = forearm.closestPointToPoint(butt, true, new Vector3());
        // Allow the radius of the wrist plus the thickness of the stick.
        expect(nearest.distanceTo(butt), hit.voice).toBeGreaterThan(0.12);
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
