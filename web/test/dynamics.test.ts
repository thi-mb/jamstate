// The band stays under a player who plays softer than they usually do: within a bar, whatever level the leader has it
// at, and back up when they are. What it heard is in the recording, so a replay has the same bars.
import { describe, expect, it } from "vitest";
import { loadChart, type ChartJSON } from "../src/core/chart";
import { SoftEar, softCeiling } from "../src/core/dynamics";
import { Engine, type BarPlan, type CommittedBar, type EngineOptions } from "../src/core/engine";
import { NoteTracker } from "../src/core/features";
import type { Observation } from "../src/core/musicians";
import { checkSession, replaySession, SessionRecorder } from "../src/core/session";

const CHART: ChartJSON = {
  title: "Dynamics", genre: "funk", bpm: 112, key: "Fm", time_sig: "4/4", phrase_bars: 4, count_in: 0,
  sections: [{ name: "verse", bars: 32, intensity: 0.8, chords: ["Fm", "Db", "Bbm", "C7"] }],
  form: ["verse"],
};

const playing = (vel: number, n = 8, note = 60): Observation[] => Array.from({ length: n }, (_, i) => ({ id: `${i}`, onset: i * 0.75, available: i * 0.75, note, vel, dur: 0.3 }));

describe("the ear for softer playing", () => {
  const settled = () => {
    const ear = new SoftEar();
    for (let i = 0; i < 8; i++) ear.next(playing(90 + (i % 3) * 5));
    return ear;
  };
  it("compares with the player's own usual, not with a fixed loudness", () => {
    const soft = new SoftEar();
    for (let i = 0; i < 8; i++) expect(soft.next(playing(40))).toBe(0);
    expect(soft.next(playing(15))).toBe(1);
    const ear = settled();
    expect(ear.next(playing(92))).toBe(0);
    expect(ear.next(playing(60))).toBeGreaterThan(0.3);
    expect(ear.next(playing(60))).toBeLessThan(0.6);
    expect(ear.next(playing(30))).toBe(1);
  });
  it("needs a few bars before there is a usual", () => {
    const ear = new SoftEar();
    ear.next(playing(100));
    expect(ear.next(playing(20))).toBe(0);
  });
  it("holds through a rest and a held chord: neither is soft playing", () => {
    const ear = settled();
    expect(ear.next([])).toBe(0);
    expect(ear.next(playing(20, 1))).toBe(0);
    ear.next(playing(30));
    expect(ear.next([])).toBe(1);
  });
  it("counts muted strums, and a chord's notes as one attack", () => {
    const ear = settled();
    expect(ear.next(playing(30, 8, -1))).toBe(1);
    const strum = (vel: number) => playing(vel).flatMap((o) => [o, { ...o, id: `${o.id}b`, onset: o.onset + 0.02, note: 64, vel: 15 }]);
    expect(ear.next(strum(92))).toBe(0);
  });
  it("reacts less when the player turns the sensitivity down", () => {
    const [a, b] = [settled(), settled()];
    expect(b.next(playing(50), 0.5)).toBeLessThan(a.next(playing(50)));
  });
});

/** Plays 24 bars with the player at `vel(bar)`; `during` runs before a bar is prepared. */
function jam(vel: (bar: number) => number, during: (bar: number, e: Engine) => void = () => {}, opts: EngineOptions = {}) {
  const engine = new Engine(loadChart(CHART), { seed: 5, musicians: { version: 4 }, ...opts });
  const rec = new SessionRecorder({ chart: CHART, genre: "funk", swing: null, band: engine.band, seed: 5, countIn: 0, config: opts.config ?? {}, leader: "none", everyBars: 4, musicians: { version: 4 } });
  const tracker = new NoteTracker();
  engine.listenTo(tracker);
  engine.softEar = new SoftEar();
  const plans: BarPlan[] = [];
  for (let bar = 0; bar < 24; bar++) {
    during(bar, engine);
    const p = engine.nextBar()!;
    plans.push(p);
    rec.bar(p);
    for (let i = 0; i < 8; i++) {
      const [on, v] = [bar * 4 + i / 2, vel(bar)];
      tracker.noteOn(on, 60, v), tracker.noteOff(on + 0.3, 60);
      rec.note(on, 60, v), rec.note(on + 0.3, 60, 0);
    }
  }
  return { engine, plans, file: () => checkSession(JSON.parse(JSON.stringify(rec.finish(engine)))) };
}
const loudness = (p: BarPlan) => p.events.reduce((s, e) => s + e.vel, 0) / p.events.length;
/** Down for bars 10–13. */
const dips = (bar: number) => (bar >= 10 && bar < 14 ? 30 : 95);

describe("the band under a softer player", () => {
  it("comes down with the next bar, is at a quiet level the one after, and is back up when they are", () => {
    const { plans } = jam(dips);
    const flat = jam(() => 95).plans;
    expect(plans.slice(0, 11).map((p) => p.events)).toEqual(flat.slice(0, 11).map((p) => p.events));
    expect(loudness(plans[11])).toBeLessThan(0.93 * loudness(flat[11]));
    expect(loudness(plans[12])).toBeLessThan(0.8 * loudness(flat[12]));
    expect(plans.slice(9, 18).map((p) => p.level)).toEqual([3, 3, 2, 1, 1, 1, 2, 3, 3]);
    expect(plans[17].events).toEqual(flat[17].events);
  });
  it("tells the musicians who prepare ahead the level they will play at", () => {
    const seen: CommittedBar[] = [];
    jam(dips, undefined, { onBarCommitted: (c) => seen.push(c) });
    // Prepared for with what was heard so far: at most the one step a bar makes away.
    for (let i = 1; i < seen.length; i++) expect(Math.abs(seen[i].ctx.level - seen[i - 1].upcoming!.level), `bar ${i}`).toBeLessThanOrEqual(1);
    expect(seen[11].upcoming!.level).toBe(2);
    expect(seen[12].upcoming!.level).toBe(1);
  });
  it("keeps the leader's level for when they come back: a leader's own way down is left at that", () => {
    const jev = (bar: number, e: Engine, value: number) => {
      if (bar === 4) e.submit([{ move: "set_intensity", value: 0.95, reason: "Building with you" }], "jev");
      if (bar === 13) e.submit([{ move: "set_intensity", value, reason: "Easing back with you" }], "jev");
    };
    const { plans, engine } = jam(dips, (bar, e) => jev(bar, e, 0.5));
    expect(engine.log).toMatchObject([{ status: "applied" }, { status: "rejected", note: "already down with you" }]);
    expect(plans[17].level).toBe(3);
    // Further down than the player took it is the leader's call.
    const out = jam(dips, (bar, e) => jev(bar, e, 0.1));
    expect(out.engine.log).toMatchObject([{ status: "applied" }, { status: "applied" }]);
    expect(out.plans[17].level).toBe(0);
  });
  it("goes where the player sends it: a Build cue and a level set by hand win over soft playing", () => {
    const quiet = (bar: number) => (bar >= 10 ? 30 : 95);
    const held = jam(quiet).plans;
    expect(held[19].intensity).toBeCloseTo(softCeiling(1));
    const hand = jam(quiet, (bar, e) => bar === 16 && e.submit([{ move: "set_intensity", value: 0.9, reason: "" }], "you")).plans;
    expect(hand[19].level).toBe(3);
    const cue = jam(quiet, (bar, e) => bar === 16 && e.cue("build")).plans;
    expect(cue[18].intensity).toBeGreaterThan(held[18].intensity);
    // Less, from where the band is rather than from the leader's level above it.
    const less = jam(quiet, (bar, e) => bar === 16 && e.cue("take_down")).plans;
    expect(less[18].intensity).toBeLessThan(held[18].intensity);
  });
  it("replays note for note from the recording, which says how soft it was", async () => {
    const f = jam(dips).file();
    expect(f.controls.filter((c) => c.kind === "softness").length).toBeGreaterThan(1);
    expect((await replaySession(f)).mismatches).toEqual([]);
    // A recording from before this has no softness and plays as it did.
    const before = jam(dips, (_, e) => (e.softEar = null)).file();
    expect(before.controls).toEqual([]);
    expect((await replaySession(before)).mismatches).toEqual([]);
  });
});
