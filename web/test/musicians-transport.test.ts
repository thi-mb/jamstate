// v0.7.1, increment 3c: the musicians on the real scheduler. The page's
// Transport commits bar N+1 at the start of bar N's last beat, less the
// lookahead, and plays what it gets; the musicians have to be ready by then and
// must not make a note late. Driven here the way the page drives it: a fake
// clock ticked every 25 ms, a player whose notes reach the band a moment after
// they are played, and a recorder taking the notes and the bars.
import { describe, expect, it } from "vitest";
import { DEFAULT_LOOKAHEAD } from "../src/core/engine";
import { NoteTracker } from "../src/core/features";
import { COMPING_VERSION, type Policies } from "../src/core/musicians";
import { COMPING_POLICIES } from "../src/core/policies";
import { replaySession, SessionRecorder, type SessionFile } from "../src/core/session";
import { Transport, type Sink } from "../src/core/transport";
import { applySteps, CHARTS, engineFor, SONGS, type SongSpec } from "./musicians-songs";

const BPB = 4;
const SIX = SONGS.find((s) => s.name === "funk, all six roles")!;
const SPEC: SongSpec = { ...SIX, steps: { 6: [{ cue: "build" }], 14: [{ cue: "drums_break" }] } };
const SPB = 60 / 112; // the chart's tempo: a beat in seconds
const BAR = BPB * SPB;
const TICK = 0.025; // the page's worker timer
const ARRIVES = 0.04; // a played note reaches the band this long after it sounds
const RIFF = [
  [0, 0.75, 1.25, 1.5, 2, 2.75, 3.25],
  [0, 0.75, 1.25, 1.5, 2, 2.75],
];

/** A bar's commit deadline on the clock: the start of the last beat of the bar before it, less the lookahead. */
const deadlineOf = (bar: number, lookahead: number) => (bar - 1) * BAR + (BPB - 1) * SPB - lookahead;

interface Stall {
  /** The bar whose deadline the stall lands on. */
  bar: number;
  /** How many ticks, from the first at or after that deadline, never come: the main thread is busy. */
  ticks: number;
}

interface Live {
  file: SessionFile;
  lateNotes: number;
  worst: number;
  commits: { bar: number; late: number; cutoff: number | undefined; nominal: number; fallbacks: Record<string, string> }[];
}

/** The six-piece funk band for `bars` bars, ticked like the page, with its commits stalled where asked. */
function live(opts: { bars?: number; stalls?: Stall[]; policies?: Policies } = {}): Live {
  const bars = opts.bars ?? 34;
  const engine = engineFor(SPEC, { musicians: { version: COMPING_VERSION }, config: { loop: true }, ...(opts.policies ? { policies: opts.policies } : {}) });
  const tracker = new NoteTracker();
  engine.listenTo(tracker);
  const rec = new SessionRecorder({ chart: CHARTS[SPEC.genre], genre: SPEC.genre, swing: null, band: engine.band, seed: SPEC.seed, countIn: SPEC.countIn ?? 0, config: { loop: true }, leader: "none", everyBars: 1, musicians: { version: COMPING_VERSION } });

  let now = 0;
  const sink: Sink = { play: () => {}, panic: () => {} };
  const committed: { bar: number; startBeat: number; at: number; cutoff: number | undefined; fallbacks: Record<string, string> }[] = [];
  const t = new Transport(
    engine,
    { now: () => now },
    sink,
    {
      onCommit: (plan, startBeat) => {
        committed.push({ bar: plan.bar, startBeat, at: now, cutoff: plan.commit?.cutoff, fallbacks: { ...(plan.commit?.fallbacks ?? {}) } });
        rec.bar(plan);
        applySteps(engine, SPEC, plan.bar);
      },
    },
    { lookahead: DEFAULT_LOOKAHEAD, startDelay: 0 },
  );

  // The player's notes, on and off, in the order they sound; each reaches the band ARRIVES after it sounds, or when the clock next ticks.
  const played: { beat: number; note: number; on: boolean }[] = [];
  for (let bar = 4; bar < bars + 2; bar++)
    for (const at of RIFF[(bar - 4) % 2]) {
      const note = 60 + Math.round(at * 4);
      played.push({ beat: bar * BPB + at, note, on: true }, { beat: bar * BPB + at + 0.2, note, on: false });
    }
  played.sort((a, b) => a.beat - b.beat);
  let next = 0;
  const feed = () => {
    while (next < played.length && now >= t.timeAt(played[next].beat) + ARRIVES) {
      const p = played[next++];
      const available = Math.max(p.beat, t.beatAt(now));
      if (p.on) tracker.noteOn(p.beat, p.note, 90, available);
      else tracker.noteOff(p.beat, p.note, available);
      rec.note(p.beat, p.note, p.on ? 90 : 0, available);
    }
  };

  const stalls = (opts.stalls ?? []).map((s) => {
    const first = Math.ceil(deadlineOf(s.bar, t.lookahead) / TICK - 1e-9);
    return { from: first, to: first + s.ticks };
  });
  t.start();
  for (let i = 1; i * TICK < bars * BAR; i++) {
    now = i * TICK;
    if (stalls.some((s) => i >= s.from && i < s.to)) continue; // the main thread is busy: no tick, and nothing reaches the band
    feed();
    t.tick();
  }
  t.stop();

  return {
    file: JSON.parse(JSON.stringify(rec.finish(engine))) as SessionFile,
    lateNotes: t.lateness.notes,
    worst: t.lateness.worst,
    commits: committed.map((c) => ({ bar: c.bar, late: c.at - (t.timeAt(c.startBeat - 1) - t.lookahead), cutoff: c.cutoff, nominal: engine.cutoffFor(c.bar), fallbacks: c.fallbacks })),
  };
}

/** The roles' policies, with one that throws, one that answers for another bar and one that has no answer, each in a bar of its own. */
const FAILING: Policies = {
  ...COMPING_POLICIES,
  bass: (s, m) => {
    if (s.bar === 14) throw new Error("boom");
    return COMPING_POLICIES.bass!(s, m);
  },
  chords: (s, m) => {
    const got = COMPING_POLICIES.chords!(s, m);
    return s.bar === 18 && got ? { ...got, bar: s.bar - 1 } : got;
  },
  guitar: (s, m) => (s.bar === 22 ? null : COMPING_POLICIES.guitar!(s, m)),
};

describe("the musicians on the page's scheduler", () => {
  const run = live();

  it("are ready for every bar before it is due, and no note of theirs is late", () => {
    expect(run.commits.length).toBeGreaterThanOrEqual(33);
    expect(run.commits.map((c) => c.bar)).toEqual(run.commits.map((_, i) => i));
    expect(run.lateNotes).toBe(0);
    // Each bar after the first, which the start commits, is asked for at its deadline, to within a tick.
    for (const c of run.commits.filter((x) => x.bar > 0)) expect(c.late, `bar ${c.bar}`).toBeLessThan(TICK + 1e-9);
  });

  it("prepare each bar from what the band could have heard by its nominal cutoff, whenever the tick came", () => {
    for (const c of run.commits) if (c.cutoff !== undefined) expect(c.cutoff).toBe(c.nominal);
    expect(run.commits.filter((c) => c.cutoff !== undefined).length).toBeGreaterThan(20);
  });

  it("play the same again from the file the page wrote", async () => {
    const r = await replaySession(run.file);
    expect(r.mismatches).toEqual([]);
    expect(r.bars.length).toBe(run.file.bars.length);
  });
});

describe("a bar whose deadline is missed, and bars the policies can't answer", () => {
  // The three ticks that should have asked for bar 20 at its deadline never come: it is asked for 75 to 100 ms late. That is as long as the
  // lookahead lets a tick be missed, for the notes already handed to the sink would run dry, but it is well inside the beat the bar has in hand.
  const run = live({ stalls: [{ bar: 20, ticks: 3 }], policies: FAILING });

  it("is still ready in time, and nothing is late", () => {
    const stalled = run.commits.find((c) => c.bar === 20)!;
    expect(stalled.late).toBeGreaterThanOrEqual(3 * TICK - 1e-9);
    expect(stalled.late).toBeLessThanOrEqual(4 * TICK + 1e-9);
    for (const c of run.commits) if (c.bar > 0 && c.bar !== 20) expect(c.late, `bar ${c.bar}`).toBeLessThan(TICK + 1e-9);
    expect(run.lateNotes).toBe(0);
  });

  it("reads the same cutoff as it would have on time, and replays exactly, with the notes that reached it late and the fallbacks it played", async () => {
    expect(run.commits.find((c) => c.bar === 20)!.cutoff).toBe(run.commits.find((c) => c.bar === 20)!.nominal);
    const r = await replaySession(run.file);
    expect(r.mismatches).toEqual([]);
    const fallbacks = (bar: number) => run.commits.find((c) => c.bar === bar)!.fallbacks;
    expect(fallbacks(14)).toEqual({ bass: "policy_failed" });
    expect(fallbacks(18)).toEqual({ chords: "stale" });
    expect(fallbacks(22)).toEqual({ guitar: "no_intention" });
    expect(run.commits.filter((c) => Object.keys(c.fallbacks).length).map((c) => c.bar)).toEqual([14, 18, 22]);
  });

  it("is the same band as one whose tick was on time, in every bar before the stall and in the notes it played", () => {
    const plain = live({ policies: FAILING });
    const [a, b] = [plain.file.bars, run.file.bars];
    for (let i = 0; i < 20; i++) expect(b[i].hash, `bar ${i}`).toBe(a[i].hash);
  });

  it("would show late notes if the stall outlasted the lookahead: the count is live", () => {
    const hard = live({ stalls: [{ bar: 20, ticks: 6 }] });
    expect(hard.lateNotes).toBeGreaterThan(0);
    expect(hard.worst).toBeGreaterThan(0);
  });
});
