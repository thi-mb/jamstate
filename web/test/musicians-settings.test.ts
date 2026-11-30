// v0.7.1: what the player has chosen in Studio and on Stage reaches the engine whichever setting changed last.
//
// The page holds four things: whether the musicians listen, whether the band may substitute chords, whether Follow Me is on (the
// follower owns the harmony, so there is nothing to substitute) and what is muted or soloed. The substitutions are in force exactly
// when the box offers them: the musicians listening, on a charted song. Every change of any of them goes through one call, so none
// leaves the engine holding another's old value (a box that shows "on" over a band that never heard of it).
import { describe, expect, it } from "vitest";
import { loadChart, type ChartJSON } from "../src/core/chart";
import { Engine, type BarPlan, type PlayerSettings } from "../src/core/engine";
import { getGenre } from "../src/core/genres";
import { NoteTracker } from "../src/core/features";
import { MUSICIANS_VERSION } from "../src/core/musicians";
import { replaySession, SessionRecorder, type SessionFile } from "../src/core/session";
import type { Part } from "../src/core/types";

const CADENCE: ChartJSON = {
  version: "0.2", title: "Cadence", bpm: 120, time_sig: "4/4", key: "C major", genre: "jazz", phrase_bars: 4,
  band: { drums: "brushes", bass: "upright", chords: "piano" },
  sections: [{ name: "A", bars: 4, chords: ["Dm7", "G7", "Cmaj7", "Cmaj7"] }],
  form: ["A"],
};
const BPB = 4;
const DB7 = [61, 65, 68, 71];
const inDominant = (bar: number) => bar % 4 === 1;
const inTonic = (bar: number) => bar % 4 === 2;

/** The settings as the page holds them. */
const held = (over: Partial<PlayerSettings> = {}): PlayerSettings => ({ musicians: false, substitutions: false, followMe: false, muted: [], solo: [], ...over });

interface Take {
  engine: Engine;
  plans: BarPlan[];
  file: SessionFile;
}

/** The cadence over a loop, the player voicing D flat 7 in every dominant bar, and `change` called after each bar the way a click on the page lands. */
function take(opts: { bars: number; start: PlayerSettings; change?: (bar: number, engine: Engine) => void }): Take {
  const chart = loadChart(CADENCE);
  const engine = new Engine(chart, { seed: 5, genre: getGenre("jazz"), config: { loop: true }, countIn: 0, ...(opts.start.musicians ? { musicians: { version: MUSICIANS_VERSION } } : {}) });
  const tracker = new NoteTracker();
  engine.listenTo(tracker);
  engine.applyPlayerSettings(opts.start);
  const rec = new SessionRecorder({ chart: CADENCE, genre: "jazz", swing: null, band: engine.band, seed: 5, countIn: 0, config: { loop: true }, leader: "none", everyBars: 1, ...(opts.start.musicians ? { musicians: { version: MUSICIANS_VERSION } } : {}) });
  const plans: BarPlan[] = [];
  for (let b = 0; b < opts.bars; b++) {
    const plan = engine.nextBar()!;
    plans.push(plan);
    rec.bar(plan);
    if (inDominant(plan.bar)) for (const [i, note] of DB7.entries()) { tracker.noteOn(plan.bar * BPB + i * 0.01, note, 90); tracker.noteOff(plan.bar * BPB + 2, note); rec.note(plan.bar * BPB + i * 0.01, note, 90); rec.note(plan.bar * BPB + 2, note, 0); }
    if (inTonic(plan.bar)) { tracker.noteOn(plan.bar * BPB, 60, 90); tracker.noteOff(plan.bar * BPB + 2, 60); rec.note(plan.bar * BPB, 60, 90); rec.note(plan.bar * BPB + 2, 60, 0); }
    opts.change?.(plan.bar, engine);
  }
  return { engine, plans, file: JSON.parse(JSON.stringify(rec.finish(engine))) as SessionFile };
}

/** The chord the band performed in each dominant bar (the plan's slots; its `chords` are the written ones). */
const dominantChords = (t: Take) => t.plans.filter((p) => inDominant(p.bar)).map((p) => [p.bar, p.slots?.[0].chord ?? p.chords[0]] as const);
const substituted = (t: Take) => dominantChords(t).filter(([, chord]) => chord === "Db7").map(([bar]) => bar);
const kinds = (e: Engine) => e.controls.map((c) => `${c.at}:${c.kind}${"on" in c ? (c.on ? "+" : "-") : ""}`);

describe("the engine holds the settings the player chose, whichever changed last", () => {
  it("allowed while the musicians were off, the substitutions take effect when the musicians come on", () => {
    const t = take({
      bars: 24,
      start: held({ musicians: false, substitutions: true }),
      change: (bar, e) => { if (bar === 5) e.applyPlayerSettings(held({ musicians: true, substitutions: true })); },
    });
    // The box said "on" all along; the band has to agree once it listens.
    expect(t.engine.allowsSubstitutions).toBe(true);
    expect(kinds(t.engine).sort()).toEqual(["5:musicians+", "5:substitutions+"]);
    expect(substituted(t).length).toBeGreaterThanOrEqual(2);
    expect(substituted(t)[0]).toBeGreaterThan(5);
    // With the musicians off, nothing is substituted.
    for (const [bar, chord] of dominantChords(t)) if (bar <= 5) expect(chord, `bar ${bar}`).toBe("G7");
  });

  it("turning the musicians off takes the substitutions with it, and turning them on again brings the player's setting back", () => {
    const t = take({
      bars: 40,
      start: held({ musicians: true, substitutions: true }),
      change: (bar, e) => {
        if (bar === 14) e.applyPlayerSettings(held({ musicians: false, substitutions: true }));
        if (bar === 26) e.applyPlayerSettings(held({ musicians: true, substitutions: true }));
      },
    });
    // The musicians were on from the start (an engine option, not a control); every change after is recorded where it lands.
    expect(kinds(t.engine)).toEqual(["-1:substitutions+", "14:musicians-", "14:substitutions-", "26:musicians+", "26:substitutions+"]);
    expect(t.engine.allowsSubstitutions).toBe(true);
    const bars = substituted(t);
    expect(bars.some((b) => b < 14)).toBe(true);
    expect(bars.some((b) => b > 15 && b < 27)).toBe(false);
    expect(bars.some((b) => b > 27)).toBe(true);
  });

  it("Follow Me leaves the band no chords to substitute, and leaving it gives them back", () => {
    const e = new Engine(loadChart(CADENCE), { seed: 5, genre: getGenre("jazz"), config: { loop: true }, countIn: 0, musicians: { version: MUSICIANS_VERSION } });
    e.applyPlayerSettings(held({ musicians: true, substitutions: true }));
    expect(e.allowsSubstitutions).toBe(true);
    e.applyPlayerSettings(held({ musicians: true, substitutions: true, followMe: true }));
    expect(e.allowsSubstitutions).toBe(false);
    e.applyPlayerSettings(held({ musicians: true, substitutions: true, followMe: false }));
    expect(e.allowsSubstitutions).toBe(true);
    // The player's own choice is what it comes back to: turned off, it stays off.
    e.applyPlayerSettings(held({ musicians: true, substitutions: false }));
    expect(e.allowsSubstitutions).toBe(false);
    e.applyPlayerSettings(held({ musicians: true, substitutions: false, followMe: true }));
    e.applyPlayerSettings(held({ musicians: true, substitutions: false }));
    expect(e.allowsSubstitutions).toBe(false);
  });

  it("says nothing twice: the same settings again change nothing and record nothing", () => {
    const e = new Engine(loadChart(CADENCE), { seed: 5, genre: getGenre("jazz"), config: { loop: true }, countIn: 0 });
    const s = held({ musicians: true, substitutions: true, muted: ["guitar"], solo: [] });
    e.applyPlayerSettings(s);
    const once = kinds(e).sort();
    for (let i = 0; i < 3; i++) e.applyPlayerSettings(s);
    expect(kinds(e).sort()).toEqual(once);
    expect(once).toEqual(["-1:musicians+", "-1:stage", "-1:substitutions+"]);
  });

  it("passes Stage on: the roles muted or soloed are what the engine holds, in the order the band lists them", () => {
    const e = new Engine(loadChart(CADENCE), { seed: 5, genre: getGenre("jazz"), config: { loop: true }, countIn: 0, musicians: { version: MUSICIANS_VERSION } });
    e.applyPlayerSettings(held({ musicians: true, muted: ["chords", "drums"] as Part[], solo: [] }));
    expect(e.controls.filter((c) => c.kind === "stage")).toEqual([{ at: -1, kind: "stage", muted: ["drums", "chords"], solo: [] }]);
    e.applyPlayerSettings(held({ musicians: true, muted: [], solo: ["bass"] }));
    expect(e.controls.filter((c) => c.kind === "stage").at(-1)).toEqual({ at: -1, kind: "stage", muted: [], solo: ["bass"] });
  });

  it("is what a replay plays: the take with the musicians switched on mid-song and off again replays exactly", async () => {
    const t = take({
      bars: 40,
      start: held({ musicians: false, substitutions: true }),
      change: (bar, e) => {
        if (bar === 5) e.applyPlayerSettings(held({ musicians: true, substitutions: true }));
        if (bar === 21) e.applyPlayerSettings(held({ musicians: false, substitutions: true }));
        if (bar === 29) e.applyPlayerSettings(held({ musicians: true, substitutions: true }));
      },
    });
    expect(substituted(t).length).toBeGreaterThanOrEqual(2);
    const replayed = await replaySession(t.file);
    expect(replayed.mismatches).toEqual([]);
    expect(replayed.plans.length).toBe(t.plans.length);
  });
});
