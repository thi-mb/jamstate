// v0.7.1, increment 3c: what Stage, the recap and the fretboard show of a bar
// the musicians played. One reader of the plan, so they agree: the chords the
// band performed (with the written ones beside them when they differ), the chord
// sounding and the chord coming, why the band did what it did, and what each
// role did, taken from what it played and not from what it was asked to do.
import { describe, expect, it } from "vitest";
import { loadChart, type ChartJSON } from "../src/core/chart";
import { Engine, type BarPlan } from "../src/core/engine";
import { NoteTracker } from "../src/core/features";
import { chordView } from "../src/core/fretboard";
import { getGenre } from "../src/core/genres";
import { COMPING_VERSION, HARMONY_VERSION, type CommitRecord, type PlayedAction } from "../src/core/musicians";
import { buildRecap } from "../src/core/recap";
import { SessionRecorder, type SessionFile } from "../src/core/session";
import { barNote, describeChords, rolesLine, shownChords, shownReason, shownRoles, shownSlots, slotAt, stageChords } from "../src/core/shown";
import type { Part } from "../src/core/types";
import { applySteps, CHARTS, engineFor, SONGS } from "./musicians-songs";

const BPB = 4;

/** A cadence in C, looped, and a player who holds an A flat through the dominant: the band colours it, but only when it hears. */
const CADENCE: ChartJSON = {
  version: "0.2", title: "Cadence", bpm: 120, time_sig: "4/4", key: "C major", genre: "jazz", phrase_bars: 4,
  band: { drums: "brushes", bass: "upright", chords: "piano" },
  sections: [{ name: "A", bars: 4, chords: ["Dm7", "G7", "Cmaj7", "Cmaj7"] }],
  form: ["A"],
};
const chart = loadChart(CADENCE);

function cadence(opts: { bars?: number; substitutions?: boolean; countIn?: number } = {}): { plans: BarPlan[]; file: SessionFile } {
  const countIn = opts.countIn ?? 0;
  const engine = new Engine(chart, { seed: 5, genre: getGenre("jazz"), config: { loop: true }, countIn, musicians: { version: HARMONY_VERSION } });
  const rec = new SessionRecorder({ chart: CADENCE, genre: "jazz", swing: null, band: engine.band, seed: 5, countIn, config: { loop: true }, leader: "none", everyBars: 1, musicians: { version: HARMONY_VERSION } });
  engine.setSubstitutions(opts.substitutions ?? true);
  const tracker = new NoteTracker();
  engine.listenTo(tracker);
  const plans: BarPlan[] = [];
  for (let b = 0; b < (opts.bars ?? 16); b++) {
    const plan = engine.nextBar()!;
    plans.push(plan);
    rec.bar(plan);
    const at = plan.bar - countIn;
    const held = at % 4 === 1 ? 68 : at % 4 === 2 ? 67 : 0;
    if (held && at >= 0) {
      tracker.noteOn(plan.bar * BPB, held, 90);
      tracker.noteOff(plan.bar * BPB + 2, held);
      rec.note(plan.bar * BPB, held, 90);
      rec.note(plan.bar * BPB + 2, held, 0);
    }
  }
  return { plans, file: JSON.parse(JSON.stringify(rec.finish(engine))) as SessionFile };
}

describe("the chords a bar shows", () => {
  const { plans } = cadence();
  const coloured = plans.find((p) => p.referenceSlots)!;
  const plain = plans.find((p) => !p.referenceSlots && p.kind === "play")!;

  it("are the ones the band performed, as the page spells them, with the written ones beside them when they differ", () => {
    expect(coloured.chords).toEqual(["G7"]);
    expect(shownChords(coloured)).toEqual({ chords: ["G7♭9"], written: ["G7"] });
    expect(shownChords(plain)).toEqual({ chords: [plain.chords[0]], written: null });
  });

  it("are the written ones, flats and sharps spelled the same way, when the plan carries no performed slots", () => {
    expect(shownChords({ chords: ["Bb7", "F#m7b5"] })).toEqual({ chords: ["B♭7", "F♯m7♭5"], written: null });
    expect(describeChords(["G7b9"], ["G7b9"])).toEqual({ chords: ["G7♭9"], written: null });
    expect(describeChords(["Dm7", "G7b9"], ["Dm7", "G7"])).toEqual({ chords: ["Dm7", "G7♭9"], written: ["Dm7", "G7"] });
    expect(describeChords(["G7"], [])).toEqual({ chords: ["G7"], written: null });
  });

  it("come from the slots the band performed for every reader: the fretboard, Stage and the recap alike", () => {
    expect(shownSlots(chart, coloured).map((s) => s.chord.symbol)).toEqual(["G7b9"]);
    expect(chordView(chart, coloured, 1, null).chord?.symbol).toBe("G7b9");
    // Without them, the chart's chords, and nothing in a count-in.
    expect(shownSlots(chart, { ...coloured, slots: undefined, referenceSlots: undefined }).map((s) => s.chord.symbol)).toEqual(["G7"]);
    const counted = cadence({ countIn: 1, bars: 3 }).plans;
    expect(counted[0].kind).toBe("count_in");
    expect(shownSlots(chart, counted[0])).toEqual([]);
  });

  it("find the slot sounding at a beat, the first when none does", () => {
    const slots = [{ start: 0, dur: 2 }, { start: 2, dur: 2 }];
    expect(slotAt(slots, 1.99)).toBe(slots[0]);
    expect(slotAt(slots, 2)).toBe(slots[1]);
    expect(slotAt(slots, 7)).toBe(slots[0]);
    expect(slotAt([], 1)).toBeUndefined();
  });
});

describe("the chord Stage shows sounding and the one it shows coming", () => {
  const { plans } = cadence();
  // Bar 5 is the second pass's dominant, which the held A flat at bar 5 (a G7 bar) coloured; the bar before it is a Dm7 bar.
  const dom = plans.find((p) => p.referenceSlots)!;
  const before = plans[dom.bar - 1];

  it("show the chord the band performs in the bar that follows, not the one written", () => {
    const now = stageChords(chart, before, 1, dom);
    expect(now).toEqual({ current: "Dm7", next: "G7♭9", anticipate: false });
    expect(stageChords(chart, before, 3.2, dom).anticipate).toBe(true);
    // Before that bar is published, the chart's.
    expect(stageChords(chart, before, 1, undefined)).toEqual({ current: "Dm7", next: "G7", anticipate: false });
  });

  it("show the chord sounding in the bar being played as performed", () => {
    expect(stageChords(chart, dom, 0, plans[dom.bar + 1]).current).toBe("G7♭9");
    expect(stageChords(chart, undefined, 0, undefined)).toEqual({ current: null, next: null, anticipate: false });
  });

  it("walk the slots of a bar, then on to the next bar, then to the top of the form after the last", () => {
    const two = loadChart({ ...CADENCE, sections: [{ name: "A", bars: 2, chords: ["Dm7 G7", "Cmaj7"] }] });
    const engine = new Engine(two, { seed: 5, genre: getGenre("jazz"), config: { loop: true }, countIn: 0 });
    const [a, b] = [engine.nextBar()!, engine.nextBar()!];
    expect(stageChords(two, a, 0.5, b)).toEqual({ current: "Dm7", next: "G7", anticipate: false });
    expect(stageChords(two, a, 1.5, b)).toEqual({ current: "Dm7", next: "G7", anticipate: true });
    expect(stageChords(two, a, 2.5, b)).toEqual({ current: "G7", next: "Cmaj7", anticipate: false });
    expect(stageChords(two, a, 3.5, b)).toEqual({ current: "G7", next: "Cmaj7", anticipate: true });
    expect(stageChords(two, b, 1, undefined)).toEqual({ current: "Cmaj7", next: "Dm7", anticipate: false });
  });

  it("look to the first bar of the form from a count-in, and say nothing for a bar that isn't there", () => {
    const counted = cadence({ countIn: 1, bars: 3 }).plans;
    expect(stageChords(chart, counted[0], 2, undefined)).toEqual({ current: null, next: "Dm7", anticipate: false });
    expect(stageChords(chart, counted[0], 3.5, counted[1])).toEqual({ current: null, next: "Dm7", anticipate: true });
  });

  it("follow Follow Me's own guess for the bar after a live one until that bar is published", () => {
    const live = { ...plans[0], liveHarmony: true, chords: ["Am7"], slots: undefined, referenceSlots: undefined } as BarPlan;
    expect(stageChords(chart, live, 1, undefined, "D7")).toEqual({ current: "Am7", next: "D7", anticipate: false });
    expect(stageChords(chart, live, 1, undefined, null).next).toBe("Am7");
    expect(stageChords(chart, live, 1, { ...live, chords: ["D7"] } as BarPlan, "E7").next).toBe("D7");
  });
});

/** The six-piece funk band over a riff that leaves the last beat open. */
function funk(opts: { stage?: Record<number, { muted: Part[]; solo: Part[] }>; bars?: number } = {}): { plans: BarPlan[]; file: SessionFile } {
  const spec = SONGS.find((s) => s.name === "funk, all six roles")!;
  const engine = engineFor(spec, { musicians: { version: COMPING_VERSION } });
  const rec = new SessionRecorder({ chart: CHARTS[spec.genre], genre: spec.genre, swing: null, band: engine.band, seed: spec.seed, countIn: spec.countIn ?? 0, config: {}, leader: "none", everyBars: 1, musicians: { version: COMPING_VERSION } });
  const tracker = new NoteTracker();
  engine.listenTo(tracker);
  const riff = [[0, 0.75, 1.25, 1.5, 2, 2.75, 3.25], [0, 0.75, 1.25, 1.5, 2, 2.75]];
  const plans: BarPlan[] = [];
  for (let b = 0; b < (opts.bars ?? 30); b++) {
    const plan = engine.nextBar();
    if (!plan) break;
    plans.push(plan);
    rec.bar(plan);
    if (plan.bar >= 4)
      for (const at of riff[(plan.bar - 4) % 2]) {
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
  return { plans, file: JSON.parse(JSON.stringify(rec.finish(engine))) as SessionFile };
}

describe("what the band says about a bar", () => {
  const { plans, file } = funk();
  const said = plans.filter((p) => shownReason(p));

  it("is the reason it recorded, and nothing for a bar it simply played", () => {
    expect(said.length).toBeGreaterThan(0);
    for (const p of said) expect(shownReason(p)).toBe(p.commit!.plan.reason);
    expect(shownReason(plans[0])).toBeNull();
    expect(shownReason({})).toBeNull();
  });

  it("names the roles that did more than keep to their groove, by what they played", () => {
    const caught = said.find((p) => p.commit!.plan.reply)!;
    const roles = shownRoles(caught);
    expect(Object.keys(roles).length).toBeGreaterThan(0);
    expect(Object.values(roles)).not.toContain("keep");
    for (const [p, did] of Object.entries(roles)) expect(caught.commit!.played[p as Part]).toBe(did);
    expect(rolesLine(roles)).toBe(Object.entries(roles).map(([p, a]) => `${p === "chords" ? "keys" : p} ${a}`).join(" · "));
    expect(rolesLine({})).toBe("");
    expect(shownRoles({})).toEqual({});
  });

  it("reads what each role played, not what it was asked to do", () => {
    const real = plans.find((p) => p.commit!.plan.reply)!.commit!;
    // Bass was asked to align and played a rest; the keys were asked to clear and played their groove.
    const swapped: CommitRecord = {
      ...real,
      plan: { ...real.plan, actions: { bass: "align", chords: "clear" }, heard: ["bass", "chords"] },
      played: { bass: "rest" as PlayedAction, chords: "keep" as PlayedAction },
    };
    expect(shownRoles({ commit: swapped })).toEqual({ bass: "rest" });
    expect(barNote({ commit: swapped }).roles).toEqual({ bass: "rest" });
    // A role that couldn't play at all is shown as silent.
    expect(shownRoles({ commit: { ...swapped, played: { bass: "silent" as PlayedAction } } })).toEqual({ bass: "silent" });
  });

  it("never names a role the player has silenced", () => {
    const muted = funk({ stage: { 11: { muted: ["guitar"], solo: [] } } });
    const after = muted.plans.filter((p) => p.bar > 12);
    expect(after.some((p) => p.commit!.played.guitar && p.commit!.played.guitar !== "keep")).toBe(true); // it did things; the player wasn't told
    for (const p of after) {
      expect(Object.keys(shownRoles(p))).not.toContain("guitar");
      expect(rolesLine(shownRoles(p))).not.toMatch(/guitar/);
    }
    // And the one who isn't muted is named, as before.
    expect(after.some((p) => Object.keys(shownRoles(p)).length > 0)).toBe(true);
  });

  it("is left out of a bar with no records, and of a session played without the musicians", () => {
    const bare = { ...plans[0], commit: undefined };
    expect(barNote(bare)).toEqual({});
    expect(file.bars.length).toBe(plans.length);
  });
});

describe("what the recap keeps of a bar", () => {
  it("carries the band's reason and the roles' moves for every bar that has them, not only a bar it changed the harmony of", () => {
    const { plans, file } = funk();
    const recap = buildRecap(file);
    expect(recap.bars).toHaveLength(plans.length);
    for (const [i, p] of plans.entries()) {
      const b = recap.bars[i];
      expect(b.reason).toBe(shownReason(p) ?? undefined);
      expect(b.roles).toEqual(Object.keys(shownRoles(p)).length ? shownRoles(p) : undefined);
    }
    // A bar the band caught on, with no change to the chords, is in there.
    const plain = recap.bars.find((b) => b.reason && !b.performed);
    expect(plain).toBeTruthy();
    expect(plain!.roles).toBeTruthy();
  });

  it("shows the harmony the band performed, with its reason, from the same plans", () => {
    const { plans, file } = cadence();
    const recap = buildRecap(file);
    const i = plans.findIndex((p) => p.referenceSlots);
    expect(recap.bars[i].performed).toEqual(["G7b9"]);
    expect(recap.bars[i].chords).toEqual(["G7"]);
    expect(recap.bars[i].reason).toBe(shownReason(plans[i]));
    expect(describeChords(recap.bars[i].performed!, recap.bars[i].chords)).toEqual(shownChords(plans[i]));
  });
});
