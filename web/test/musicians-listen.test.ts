// v0.7.1, increment 2: the musicians hear the player. What they may use is cut
// off at the commit deadline, a note's future end is not evidence, and reading
// for them takes nothing away from the conductor.
import { describe, expect, it } from "vitest";
import { Engine } from "../src/core/engine";
import { NoteTracker } from "../src/core/features";
import { HISTORY_BARS, MUSICIANS_VERSION, passThrough, type Observation, type Policy, type Snapshot } from "../src/core/musicians";
import { r4 } from "../src/core/rand";
import { applySteps, engineFor, SONGS } from "./musicians-songs";

const song = (name: string) => SONGS.find((s) => s.name === name)!;
const TRIO = song("funk trio");

describe("the tracker's observations", () => {
  const tracker = () => {
    const t = new NoteTracker();
    t.noteOn(0, 60, 90);
    t.noteOff(0.5, 60);
    t.noteOn(4.25, 64, 70);
    t.noteOff(4.75, 64);
    t.noteOn(8.5, 67, 100); // held through the cutoff
    t.noteOff(12, 67);
    t.noteOn(9.5, 72, 80); // not yet off at all
    return t;
  };

  it("carry onset, availability and velocity, in order of onset", () => {
    expect(tracker().observe(9)).toEqual<Observation[]>([
      { id: "0:60", onset: 0, available: 0, note: 60, vel: 90, dur: 0.5 },
      { id: "4.25:64", onset: 4.25, available: 4.25, note: 64, vel: 70, dur: 0.5 },
      { id: "8.5:67", onset: 8.5, available: 8.5, note: 67, vel: 100, dur: 0.5 },
    ]);
  });

  it("cut a held note at the cutoff: a future note-off is not evidence until its time", () => {
    const t = tracker();
    expect(t.observe(9).find((o) => o.note === 67)!.dur).toBe(0.5);
    expect(t.observe(10).find((o) => o.note === 67)!.dur).toBe(1.5);
    expect(t.observe(20).find((o) => o.note === 67)!.dur).toBe(3.5); // by now it has really ended
    // An open note runs to the cutoff however far that is, and no further.
    expect(t.observe(11).find((o) => o.note === 72)!.dur).toBe(1.5);
    expect(t.observe(9.5).find((o) => o.note === 72)!.dur).toBe(0);
  });

  it("leave out what had not been played or heard by the cutoff", () => {
    const t = new NoteTracker();
    t.noteOn(5, 60, 80);
    t.noteOff(5.5, 60);
    t.noteOn(6, 62, 80, 6.4); // heard 0.4 beat late (an estimate that took its time)
    t.noteOff(6.5, 62);
    expect(t.observe(4.99)).toEqual([]);
    expect(t.observe(5).map((o) => o.note)).toEqual([60]);
    expect(t.observe(6.3).map((o) => o.note)).toEqual([60]);
    expect(t.observe(6.4).map((o) => [o.note, o.onset, o.available])).toEqual([[60, 5, 5], [62, 6, 6.4]]);
    expect(t.observe(100, 6).map((o) => o.note)).toEqual([62]);
  });

  it("don't change what the conductor reads, and keep their history when it prunes", () => {
    const a = tracker();
    const b = tracker();
    const bars = [0, 4, 8, 12];
    const read = (t: NoteTracker, peek: boolean) =>
      bars.map((start) => {
        if (peek) for (const c of [start + 1, start + 3, start + 5]) t.observe(c);
        return t.bar(start, 4);
      });
    expect(read(a, true)).toEqual(read(b, false));
    // The conductor has read, and dropped, bars 0 to 12; the musicians still remember them.
    expect(a.observe(9).map((o) => o.note)).toEqual([60, 64, 67]);
    expect(a.observe(9)).toEqual(b.observe(9));
  });

  it("forget what is too old to matter", () => {
    const t = new NoteTracker();
    for (let i = 0; i < 1400; i++) {
      t.noteOn(i, 60, 80);
      t.noteOff(i + 0.5, 60);
    }
    expect(t.observe(1400).length).toBeLessThan(1400);
    expect(t.observe(1400).at(-1)!.onset).toBe(1399);
  });
});

describe("the tracker's memory", () => {
  it("keeps pruning when a note-off never comes", () => {
    const t = new NoteTracker();
    t.noteOn(0, 40, 90); // a stuck key: never released
    for (let bar = 0; bar < 4000; bar++)
      for (const at of [0, 1, 2, 3]) {
        const beat = bar * 4 + at + 0.1;
        t.noteOn(beat, 60 + at, 80);
        t.noteOff(beat + 0.5, 60 + at);
      }
    // About the last 1024 beats of notes, not all 16,000.
    expect(t.observe(16000).length).toBeLessThan(1200);
  });
});

describe("the cutoff", () => {
  it("is the commit deadline: the start of the last beat of the bar before, less the lookahead", () => {
    const e = engineFor(TRIO);
    // 112 beats per minute, and a tenth of a second ahead: 0.1 * 112 / 60 of a beat.
    const ahead = (0.1 * e.chart.bpm) / 60;
    // (To the ten-thousandth of a beat, the grid a session file keeps its beats on.)
    expect(e.cutoffFor(5)).toBe(r4(5 * 4 - 1 - ahead));
    expect(engineFor(TRIO, { lookahead: 0.25 }).cutoffFor(5)).toBe(r4(5 * 4 - 1 - (0.25 * e.chart.bpm) / 60));
  });

  it("follows the tempo of the bar before it", () => {
    const e = engineFor(TRIO);
    e.nextBar();
    e.setTempo(150);
    // Bar 1 plays at 150, but it is prepared at the deadline in bar 0, which sounds at the chart's tempo.
    expect(e.cutoffFor(1)).toBe(r4(1 * 4 - 1 - (0.1 * e.chart.bpm) / 60));
    expect(e.nextBar()!.bpm).toBe(150);
    expect(e.cutoffFor(2)).toBe(r4(2 * 4 - 1 - (0.1 * 150) / 60));
  });
});

/** An engine with musicians that tell what each bar's snapshot held, and a tracker the player's notes go into. */
function listening(extra: Partial<ConstructorParameters<typeof Engine>[1]> = {}) {
  const tracker = new NoteTracker();
  const seen: Snapshot[] = [];
  const spy: Policy = (s) => (seen.push(s), passThrough("drums")(s, {}));
  const e = engineFor(TRIO, { musicians: { version: MUSICIANS_VERSION }, policies: { drums: spy }, ...extra });
  e.listenTo(tracker);
  return { e, tracker, seen };
}

describe("what a bar hears", () => {
  it("is the player's notes up to the cutoff, held notes cut there", () => {
    const { e, tracker, seen } = listening();
    const bpb = e.chart.beatsPerBar;
    for (let b = 0; b < 8; b++) {
      const plan = e.nextBar()!;
      const at = plan.bar * bpb;
      // As the simulator plays: the whole bar goes in as soon as it is prepared, note-offs and all.
      tracker.noteOn(at + 2.5, 60 + plan.bar, 90); // a long one, into the next bar
      tracker.noteOff(at + 6.5, 60 + plan.bar);
      tracker.noteOn(at + 3.5, 80, 70); // a short one, after the next bar's cutoff
      tracker.noteOff(at + 4, 80);
    }
    expect(seen.length).toBe(8);
    for (const s of seen) {
      const cutoff = e.cutoffFor(s.bar);
      expect(s.cutoff).toBe(cutoff);
      expect(s.observations.every((o) => o.onset <= cutoff && o.available <= cutoff)).toBe(true);
      const long = s.observations.filter((o) => o.note !== 80);
      // Every long note the player had started by now, in order; the one from the bar before is cut where the cutoff falls.
      expect(long.map((o) => o.note)).toEqual(Array.from({ length: Math.min(s.bar, HISTORY_BARS) }, (_, i) => 60 + Math.max(0, s.bar - HISTORY_BARS) + i));
      if (s.bar > 0) expect(long.at(-1)!.dur).toBeCloseTo(cutoff - ((s.bar - 1) * bpb + 2.5), 3);
      if (s.bar > 1) expect(long.at(-2)!.dur).toBe(4);
      // The short one in the bar before comes after the cutoff; the one before that is in.
      expect(s.observations.filter((o) => o.note === 80).map((o) => o.onset)).toEqual(s.bar > 1 ? [...Array(Math.min(s.bar - 1, HISTORY_BARS)).keys()].map((i) => (Math.max(0, s.bar - 1 - HISTORY_BARS) + i) * bpb + 3.5) : []);
    }
  });

  it("is nothing at all when nobody is listening", () => {
    const seen: Snapshot[] = [];
    const e = engineFor(TRIO, { musicians: { version: MUSICIANS_VERSION }, policies: { drums: (s) => (seen.push(s), passThrough("drums")(s, {})) } });
    for (let b = 0; b < 3; b++) e.nextBar();
    expect(seen.map((s) => s.observations)).toEqual([[], [], []]);
    expect(seen.every((s) => s.cutoff !== undefined)).toBe(true);
  });

  it("is the same whichever way the engine was driven: a note just before the cutoff is in, just after is out", () => {
    for (const [offset, inBar] of [[-0.01, 6], [0.01, 7]] as const) {
      const { e, tracker, seen } = listening();
      const cutoff = e.cutoffFor(6);
      for (let b = 0; b < 9; b++) {
        e.nextBar();
        applySteps(e, TRIO, b);
        if (b === 5) {
          tracker.noteOn(cutoff + offset, 61, 80);
          tracker.noteOff(cutoff + offset + 0.1, 61);
        }
      }
      const first = seen.find((s) => s.observations.some((o) => o.note === 61))!;
      expect(first.bar).toBe(offset < 0 ? 6 : 7);
      expect(first.bar).toBe(inBar);
    }
  });
});
