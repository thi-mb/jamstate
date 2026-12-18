// v0.7.1, increment 3c: Stage mute and solo. A role the player has silenced
// keeps playing (unmuting picks the groove up where it is), is recorded as a
// control, and isn't heard by the others: nobody yields to it, leaves it room
// or names it as the reason for what they did.
import { describe, expect, it } from "vitest";
import type { BarPlan, Engine } from "../src/core/engine";
import { NoteTracker } from "../src/core/features";
import { COMPING_VERSION, LISTENING_VERSION, PASS_THROUGH_VERSION, reasonFor, type EnsemblePlan, type PlayedAction } from "../src/core/musicians";
import { replaySession, SessionPlayer, SessionRecorder, type SessionFile } from "../src/core/session";
import type { NoteEvent, Part } from "../src/core/types";
import { applySteps, barHashes, CHARTS, engineFor, SONGS, type SongSpec } from "./musicians-songs";

const BPB = 4;
const SIX = SONGS.find((s) => s.name === "funk, all six roles")!;
const RIFF = [
  [0, 0.75, 1.25, 1.5, 2, 2.75, 3.25],
  [0, 0.75, 1.25, 1.5, 2, 2.75],
];

interface Stage {
  muted: Part[];
  solo: Part[];
}

/** The six-piece funk band over a riff that leaves the last beat open, with the player's Stage changed after the bars given. */
function jam(opts: { stage?: Record<number, Stage>; version?: number; bars?: number; spec?: SongSpec } = {}): { file: SessionFile; plans: BarPlan[]; engine: Engine } {
  const spec = opts.spec ?? SIX;
  const version = opts.version ?? COMPING_VERSION;
  const engine = engineFor(spec, { musicians: { version } });
  const rec = new SessionRecorder({ chart: CHARTS[spec.genre], genre: spec.genre, swing: null, band: engine.band, seed: spec.seed, countIn: spec.countIn ?? 0, config: {}, leader: "none", everyBars: 1, musicians: { version } });
  const tracker = new NoteTracker();
  engine.listenTo(tracker);
  const plans: BarPlan[] = [];
  for (let b = 0; b < (opts.bars ?? 34); b++) {
    const plan = engine.nextBar();
    if (!plan) break;
    plans.push(plan);
    rec.bar(plan);
    if (plan.bar >= 4)
      for (const at of RIFF[(plan.bar - 4) % 2]) {
        const onset = plan.bar * BPB + at;
        tracker.noteOn(onset, 60 + Math.round(at * 4), 90);
        tracker.noteOff(onset + 0.2, 60 + Math.round(at * 4));
        rec.note(onset, 60 + Math.round(at * 4), 90);
        rec.note(onset + 0.2, 60 + Math.round(at * 4), 0);
      }
    const st = opts.stage?.[plan.bar];
    if (st) engine.setStage(st.muted, st.solo);
    applySteps(engine, spec, b);
  }
  return { file: JSON.parse(JSON.stringify(rec.finish(engine))) as SessionFile, plans, engine };
}

const stageControls = (f: SessionFile) => f.controls.filter((c) => c.kind === "stage");
const between = (plans: BarPlan[], from: number, to: number) => plans.filter((p) => p.bar >= from && p.bar <= to);
const yields = (p: BarPlan) => Object.values(p.commit!.played).filter((a) => a === "yield").length;

describe("a role the player silences on Stage", () => {
  const free = jam();
  const muted = jam({ stage: { 11: { muted: ["chords"], solo: [] }, 19: { muted: [], solo: [] } } });

  it("is told to the band and recorded, once, where the player did it", () => {
    expect(stageControls(muted.file)).toEqual([
      { at: 11, kind: "stage", muted: ["chords"], solo: [] },
      { at: 19, kind: "stage", muted: [], solo: [] },
    ]);
    expect(stageControls(free.file)).toEqual([]);
    // Saying it again says nothing new.
    const again = jam({ stage: { 11: { muted: ["chords"], solo: [] }, 12: { muted: ["chords"], solo: [] }, 13: { solo: [], muted: ["chords"] } }, bars: 16 });
    expect(stageControls(again.file)).toHaveLength(1);
  });

  it("still plays, is in the plan as active, and isn't heard by the others for as long as it's muted", () => {
    for (const p of between(muted.plans, 12, 19)) {
      expect(p.commit!.plan.active).toContain("chords");
      expect(p.commit!.plan.heard).not.toContain("chords");
      expect(p.events.some((e) => e.part === "chords")).toBe(true);
    }
    for (const p of [...between(muted.plans, 0, 11), ...between(muted.plans, 20, 40)]) expect(p.commit!.plan.heard).toEqual(p.commit!.plan.active);
    // The file keeps who was heard only when it isn't everyone.
    const written = muted.file.commits!.bars;
    expect(written.find((c) => c.bar === 14)!.plan.heard).toEqual(["drums", "bass", "guitar", "pad", "percussion"]);
    expect("heard" in written.find((c) => c.bar === 20)!.plan).toBe(false);
  });

  it("is not yielded to: the guitar keeps every slot while the keys are muted, and the reason doesn't name the keys", () => {
    // The premise: with everybody heard the two share slots, and a beat the keys leave open is said to be left to the drums.
    expect(between(free.plans, 12, 19).some((p) => p.commit!.plan.comping?.length)).toBe(true);
    const named = (plans: BarPlan[]) => plans.map((p) => p.commit!.plan.reason ?? "").filter((r) => /Keys/.test(r));
    expect(named(free.plans).length).toBeGreaterThan(0);
    for (const p of between(muted.plans, 12, 19)) {
      expect(p.commit!.plan.comping).toBeUndefined();
      expect(p.commit!.played.guitar).not.toBe("yield");
      expect(p.commit!.plan.reason ?? "").not.toMatch(/Keys/);
    }
    expect(muted.plans.filter((p) => p.bar > 12 && p.bar <= 19 && p.commit!.played.drums === "catch").length).toBeGreaterThan(0);
    // What the guitar plays then is the guitar's own groove, as the older band's: the same bars it plays in a run with no keys at all.
    expect(between(muted.plans, 12, 19).map(yields)).toEqual(Array(8).fill(0));
  });

  it("is not lined up with: nobody takes the kick of a muted drummer", () => {
    const drumsOut = jam({ stage: { 3: { muted: ["drums"], solo: [] } }, bars: 24 });
    expect(drumsOut.plans.filter((p) => p.bar >= 4).every((p) => p.commit!.plan.heard.includes("drums") === false)).toBe(true);
    expect(drumsOut.plans.filter((p) => p.bar >= 4).some((p) => p.commit!.plan.actions.bass === "align")).toBe(false);
    expect(drumsOut.plans.filter((p) => p.bar >= 4).some((p) => p.commit!.plan.actions.percussion === "thin")).toBe(false);
    expect(drumsOut.plans.some((p) => p.commit!.played.drums === "catch")).toBe(false);
    expect(free.plans.some((p) => p.commit!.plan.actions.bass === "align")).toBe(true);
  });

  it("has a solo silence everyone else, and is back among the heard when the solo goes", () => {
    const solo = jam({ stage: { 15: { muted: [], solo: ["chords"] }, 19: { muted: [], solo: [] } } });
    for (const p of between(solo.plans, 16, 19)) expect(p.commit!.plan.heard).toEqual(["chords"]);
    for (const p of between(solo.plans, 20, 33)) expect(p.commit!.plan.heard).toEqual(p.commit!.plan.active);
    // A muted role that is also soloed is silenced, as on the mixer.
    const both = jam({ stage: { 6: { muted: ["chords"], solo: ["chords", "guitar"] } }, bars: 12 });
    expect(both.plans[8].commit!.plan.heard).toEqual(["guitar"]);
  });
});

describe("a recording that has a Stage mute in it", () => {
  const stage = { 11: { muted: ["chords"] as Part[], solo: [] as Part[] }, 19: { muted: [] as Part[], solo: ["drums"] as Part[] }, 25: { muted: [] as Part[], solo: [] as Part[] } };
  const rec = jam({ stage });

  it("plays back exactly, with every bar and plan as recorded, from its records", async () => {
    const back = await replaySession(rec.file);
    expect(back.mismatches).toEqual([]);
    expect(barHashes(back.plans)).toEqual(barHashes(rec.plans));
    expect(back.plans.map((p) => p.commit)).toEqual(rec.plans.map((p) => p.commit));
  });

  it("plays back from the player alone, the control putting the band where it was", async () => {
    const { commits: _, ...old } = rec.file;
    const back = await replaySession(old);
    expect(back.mismatches).toEqual([]);
    expect(back.plans.map((p) => p.commit)).toEqual(rec.plans.map((p) => p.commit));
    expect((await replaySession(rec.file, { compare: {} })).differences).toEqual([]);
  });

  it("replays its own Stage into the engine, so the controls it records are the controls it was given", () => {
    const player = new SessionPlayer(rec.file);
    for (let k = 0; k < rec.plans.length; k++) player.nextBar();
    expect(player.engine.controls.filter((c) => c.kind === "stage")).toEqual(stageControls(rec.file));
  });

  it("is run again with the same Stage when asked to compare, and the roles that were muted are still not heard", async () => {
    const other = await replaySession(rec.file, { compare: { musicians: LISTENING_VERSION } });
    expect(other.plans[14].commit!.plan.heard).not.toContain("chords");
    expect(other.plans[22].commit!.plan.heard).toEqual(["drums"]);
  });

  it("seeks to a bar in the middle of a mute and goes on as playing through would", () => {
    const player = new SessionPlayer(rec.file);
    player.fastForward(15);
    expect(player.engine.silenced).toEqual(["chords"]);
    const next = player.nextBar()!;
    expect(next.commit).toEqual(rec.plans[15].commit);
  });
});

describe("the Stage when the musicians come on", () => {
  it("is recorded after the switch when something is silenced, and not at all while they're off", () => {
    const engine = engineFor({ ...SIX, steps: {} });
    engine.nextBar();
    engine.setStage(["guitar"], []);
    expect(engine.controls).toEqual([]);
    engine.nextBar();
    engine.setMusicians(true, COMPING_VERSION);
    expect(engine.controls.map((c) => c.kind)).toEqual(["musicians", "stage"]);
    expect(engine.controls[1]).toEqual({ at: 1, kind: "stage", muted: ["guitar"], solo: [] });
    engine.setMusicians(false);
    engine.setStage([], []);
    expect(engine.controls.map((c) => c.kind)).toEqual(["musicians", "stage", "musicians"]);
    engine.setMusicians(true, COMPING_VERSION);
    expect(engine.controls.map((c) => c.kind)).toEqual(["musicians", "stage", "musicians", "musicians", "stage"]);
    expect(engine.controls[4]).toMatchObject({ kind: "stage", muted: [], solo: [] });
  });
});

describe("the Stage of the pass-through band", () => {
  it("is a mix change: nothing is recorded, and nothing is heard differently", () => {
    const engine = engineFor({ ...SIX, steps: {} }, { musicians: { version: PASS_THROUGH_VERSION } });
    engine.nextBar();
    engine.setStage(["chords"], ["drums"]);
    engine.nextBar();
    expect(engine.controls).toEqual([]);
    engine.setMusicians(true, COMPING_VERSION);
    expect(engine.controls.map((c) => c.kind)).toEqual(["musicians", "stage"]);
  });
});

describe("the reason", () => {
  const note = (start: number, dur: number, part: Part): NoteEvent => ({ start, dur, note: 60, vel: 90, part });
  const plan = (active: Part[], heard: Part[]): EnsemblePlan => ({ id: "9.0", bar: 9, revision: 0, slots: [], active, heard, actions: {}, reply: { role: "drums", from: 3, to: 4 } });
  const played = (extra: Partial<Record<Part, PlayedAction>> = {}): Partial<Record<Part, PlayedAction>> => ({ drums: "catch", ...extra });

  it("names only the roles the player could hear leave the beat", () => {
    const events = { chords: [note(2, 0.5, "chords")], guitar: [note(0, 1, "guitar")] };
    expect(reasonFor(plan(["drums", "chords", "guitar"], ["drums", "chords", "guitar"]), events, played(), true)).toBe("Keys and guitar left beat four to the drums");
    expect(reasonFor(plan(["drums", "chords", "guitar"], ["drums", "guitar"]), events, played(), true)).toBe("Guitar left beat four to the drums");
    expect(reasonFor(plan(["drums", "chords"], ["drums"]), events, played(), true)).toBe("Drums caught beat four");
    // A muted comper that sounds in the beat doesn't stop the others from having left it.
    expect(reasonFor(plan(["drums", "chords", "guitar"], ["drums", "guitar"]), { chords: [note(3, 0.5, "chords")], guitar: [] }, played(), true)).toBe("Guitar left beat four to the drums");
    expect(reasonFor(plan(["drums", "chords", "guitar"], ["drums", "guitar"]), {}, played({ chords: "clear" }), false)).toBe("Drums caught beat four");
  });
});
