// v0.7.1, increment 3c: what a session keeps of the musicians (when each note
// of the player's reached the band, what every bar's commit decided) and how a
// recording plays back: exactly, from its commit records, or again, under other
// settings, from the player's notes alone.
import { describe, expect, it } from "vitest";
import { defaultBand } from "../src/core/band";
import type { BarPlan } from "../src/core/engine";
import { NoteTracker } from "../src/core/features";
import { COMMITS_FORMAT, fromSessionCommit, toSessionCommit } from "../src/core/commits";
import { LISTENING_VERSION, type Policies } from "../src/core/musicians";
import { LISTENING_POLICIES } from "../src/core/policies";
import { availableOf, checkSession, playTo, replaySession, SessionRecorder, type PlayerEvent, type SessionFile } from "../src/core/session";
import { applySteps, CHARTS, engineFor, SONGS, type SongSpec, type Step } from "./musicians-songs";

const TRIO = SONGS.find((s) => s.name === "funk trio")!;
const BPB = 4;

/** The player's two-bar riff, which leaves its last beat open on the second bar. */
const RIFF: number[][] = [
  [0, 0.75, 1.25, 1.5, 2, 2.75, 3.25],
  [0, 0.75, 1.25, 1.5, 2, 2.75],
];
const FIRST_BAR = 4;
type Player = (bar: number) => number[] | null;
const riffFrom = (start: number): Player => (bar) => (bar >= start ? RIFF[(bar - start) % 2] : null);
const noteAt = (at: number) => 60 + Math.round(at * 4);

interface Touch {
  /** When the band can know of a nominal attack (absolute beat), when later than the attack itself. */
  available?: (bar: number, at: number) => number | undefined;
  length?: number;
}

interface Recorded {
  file: SessionFile;
  plans: BarPlan[];
}

/** A jam played to a pretend player the way the page records one: each bar's notes go in as soon as the bar is prepared. */
function record(opts: { spec?: SongSpec; version?: number; player?: Player; touch?: Touch; steps?: Record<number, Step[]>; bars?: number; policies?: Policies }): Recorded {
  const spec = { ...(opts.spec ?? TRIO), steps: opts.steps ?? {} };
  const engine = engineFor(spec, { ...(opts.version ? { musicians: { version: opts.version } } : {}), ...(opts.policies ? { policies: opts.policies } : {}) });
  const rec = new SessionRecorder({
    chart: CHARTS[spec.genre], genre: spec.genre, swing: null, band: engine.band, seed: spec.seed, countIn: spec.countIn ?? 0, config: {}, leader: "none", everyBars: 1,
    ...(opts.version ? { musicians: { version: opts.version } } : {}),
  });
  const tracker = new NoteTracker();
  engine.listenTo(tracker);
  const plans: BarPlan[] = [];
  for (let b = 0; b < (opts.bars ?? 20); b++) {
    const plan = engine.nextBar();
    if (!plan) break;
    plans.push(plan);
    rec.bar(plan);
    for (const at of opts.player?.(plan.bar) ?? []) {
      const onset = plan.bar * BPB + at;
      const heard = opts.touch?.available?.(plan.bar, at);
      const off = onset + (opts.touch?.length ?? 0.2);
      tracker.noteOn(onset, noteAt(at), 90, heard);
      tracker.noteOff(off, noteAt(at));
      rec.note(onset, noteAt(at), 90, heard);
      rec.note(off, noteAt(at), 0);
    }
    applySteps(engine, spec, b);
  }
  return { file: JSON.parse(JSON.stringify(rec.finish(engine))) as SessionFile, plans };
}

const caught = (plans: BarPlan[]) => plans.filter((p) => p.commit?.played.drums === "catch").map((p) => p.bar);

describe("when the band heard the player", () => {
  it("is written after the note only when it was later than the note", () => {
    const rec = new SessionRecorder({ chart: CHARTS.funk, genre: "funk", swing: null, band: defaultBand(["drums", "bass", "chords"]), seed: 1, countIn: 0, config: {}, leader: "none", everyBars: 1 });
    rec.note(4, 60, 90); // as it happened: MIDI, the computer keys
    rec.note(4.5, 62, 90, 4.5); // the same, said outright
    rec.note(5, 64, 90, 5.25); // a detection that took a quarter beat
    rec.note(5.5, 64, 0, 5.75);
    rec.note(6, 65, 90, 5); // never before it was played
    const player = (rec as unknown as { player: PlayerEvent[] }).player;
    expect(player).toEqual([[4, 60, 90], [4.5, 62, 90], [5, 64, 90, 5.25], [5.5, 64, 0, 5.75], [6, 65, 90]]);
    expect(player.map(availableOf)).toEqual([4, 4.5, 5.25, 5.75, 6]);
  });

  it("is rounded like the beat it belongs to, so a file doesn't grow digits", () => {
    const rec = new SessionRecorder({ chart: CHARTS.funk, genre: "funk", swing: null, band: defaultBand(["drums", "bass", "chords"]), seed: 1, countIn: 0, config: {}, leader: "none", everyBars: 1 });
    rec.note(4.123456789, 60, 90, 4.2000000001);
    rec.note(4.5, 60, 90, 4.50001); // inside the rounding: as it happened
    expect((rec as unknown as { player: PlayerEvent[] }).player).toEqual([[4.1235, 60, 90, 4.2], [4.5, 60, 90]]);
  });

  it("makes a note's end evidence only once the release is known", () => {
    const t = new NoteTracker();
    t.noteOn(8, 60, 90);
    t.noteOff(8.5, 60, 9.25); // let go at 8.5, heard at 9.25
    expect(t.observe(9).find((o) => o.note === 60)!.dur).toBe(1); // still held, as far as the band knows
    expect(t.observe(9.25).find((o) => o.note === 60)!.dur).toBe(0.5);
    expect(t.observe(12).find((o) => o.note === 60)!.dur).toBe(0.5);
    // A release heard as it happened is known as it happened: the same as before.
    const u = new NoteTracker();
    u.noteOn(8, 60, 90);
    u.noteOff(8.5, 60);
    expect(u.observe(9).find((o) => o.note === 60)!.dur).toBe(0.5);
  });

  it("is handed to the tracker the way the page did, on a recorded event as on a live one", () => {
    const events: PlayerEvent[] = [[5, 62, 80, 5.4], [5.5, 62, 0, 5.6], [6, 64, 80]];
    const t = new NoteTracker();
    for (const e of events) playTo(t, e);
    expect(t.observe(5.3).map((o) => o.note)).toEqual([]);
    expect(t.observe(5.4).map((o) => [o.note, o.onset, o.available, o.dur])).toEqual([[62, 5, 5.4, 0.4]]);
    expect(t.observe(5.6).map((o) => [o.note, o.dur])).toEqual([[62, 0.5]]);
    expect(t.observe(6).map((o) => o.note)).toEqual([62, 64]);
  });

  it("loads from an older file with no availability at all, as heard when it was played", async () => {
    const { file } = record({ version: LISTENING_VERSION, player: riffFrom(FIRST_BAR) });
    expect(file.player.every((e) => e.length === 3)).toBe(true);
    const old = checkSession(JSON.parse(JSON.stringify(file)));
    expect((await replaySession(old)).mismatches).toEqual([]);
  });

  // The same riff, but each attack of the bar before the catch is heard a beat late (an estimate that took its time).
  const delayed = (from: number, to: number): Touch => ({ available: (bar, at) => (bar >= from && bar <= to ? bar * BPB + at + 1 : undefined) });

  it("moves the first bar a note can shape, live and in a replay of what was recorded", async () => {
    const prompt = record({ version: LISTENING_VERSION, player: riffFrom(FIRST_BAR) });
    const late = record({ version: LISTENING_VERSION, player: riffFrom(FIRST_BAR), touch: delayed(8, 8) });
    // The riff's third pass ends on bar 9: with its last bar heard a beat late the catch has to wait for the next pass.
    expect(caught(prompt.plans)[0]).toBe(9);
    expect(caught(late.plans)[0]).not.toBe(9);
    expect(late.file.player.some((e) => e.length === 4)).toBe(true);
    const replayed = await replaySession(late.file);
    expect(replayed.mismatches).toEqual([]);
    expect(caught(replayed.plans)).toEqual(caught(late.plans));
    // The same recording with the availability taken out is a different take: the band would have heard the player at once.
    const stripped = { ...late.file, player: late.file.player.map((e) => [e[0], e[1], e[2]] as PlayerEvent) };
    expect(caught((await replaySession(stripped)).plans)[0]).toBe(9);
  });
});

describe("what each bar decided, in the session file", () => {
  // The listening band, except that keys sit bar 6 out and the bass's policy breaks down on bar 7.
  const RESTING: Policies = {
    ...LISTENING_POLICIES,
    chords: (s, m) => {
      const own = LISTENING_POLICIES.chords!(s, m);
      return own && s.bar === 6 ? { ...own, action: "rest", alternative: undefined, reply: undefined } : own;
    },
    bass: (s, m) => {
      if (s.bar === 7) throw new Error("boom");
      return LISTENING_POLICIES.bass!(s, m);
    },
  };
  const jam = record({ version: LISTENING_VERSION, player: riffFrom(FIRST_BAR), policies: RESTING, bars: 16 });

  it("holds a record for every bar the musicians played, and none when they didn't", () => {
    expect(jam.file.commits?.format).toBe(COMMITS_FORMAT);
    expect(jam.file.commits!.bars.map((c) => c.bar)).toEqual(jam.plans.map((p) => p.bar));
    expect(jam.file.commits!.bars.map((c) => c.hash)).toEqual(jam.file.bars.map((b) => b.hash));
    const off = record({ player: riffFrom(FIRST_BAR), bars: 6 });
    expect("commits" in off.file).toBe(false);
    expect("musicians" in off.file).toBe(false);
  });

  it("says what each role actually did, a rest and a fallback with the rest", () => {
    const at = (bar: number) => jam.file.commits!.bars.find((c) => c.bar === bar)!;
    expect(at(6).played).toEqual({ drums: "keep", bass: "keep", chords: "rest" });
    expect(at(6).memory.chords).toEqual(at(5).memory.chords); // a rest leaves the voicing where it was
    expect(at(7).played.bass).toBe("keep");
    expect(at(7).fallbacks).toEqual({ bass: "policy_failed" });
    expect(at(7).fallbackDetail?.bass).toMatch(/boom/);
    expect(at(8).fallbacks).toBeUndefined();
    const caught = jam.file.commits!.bars.find((c) => c.played.drums === "catch")!;
    expect(caught.plan.reply).toEqual({ role: "drums", from: 3, to: 4 });
    expect(caught.plan.reason).toBe("Keys left beat four to the drums");
    expect(caught.plan.actions).toEqual({ drums: "catch", bass: "align", chords: "clear" });
  });

  it("names the cutoff, the evidence and the hashes of the notes and the plan", () => {
    const [first, second] = [jam.file.commits!.bars[FIRST_BAR + 2], jam.file.commits!.bars[FIRST_BAR + 3]];
    expect(first.cutoff).toBeCloseTo((FIRST_BAR + 2) * BPB - 1 - (0.1 * 112) / 60, 1);
    expect(first.evidence!.count).toBeGreaterThan(5);
    expect(first.evidence!.hash).toMatch(/^[0-9a-f]{8}$/);
    // What a bar heard that the bar before it hadn't: the riff's notes of the bar in between, and nothing it had already.
    expect(first.evidence!.fresh.length).toBeGreaterThan(0);
    expect(second.evidence!.fresh.every((id) => !first.evidence!.fresh.includes(id))).toBe(true);
    expect(second.evidence!.count).toBe(first.evidence!.count + second.evidence!.fresh.length);
    expect(first.planHash).toMatch(/^[0-9a-f]{8}$/);
    expect(new Set(jam.file.commits!.bars.map((c) => c.planHash)).size).toBeGreaterThan(2);
    // The hash of a plan is the same whatever order its keys were made in.
    const c = jam.plans[9].commit!;
    expect(toSessionCommit(c).planHash).toBe(c.planHash);
    expect(fromSessionCommit(toSessionCommit(c)).planHash).toBe(c.planHash);
  });

  it("reads back as the record the engine made, through the file and back", () => {
    for (const p of jam.plans) {
      const through = fromSessionCommit(JSON.parse(JSON.stringify(toSessionCommit(p.commit!))));
      expect(through).toEqual(p.commit);
    }
  });

  it("leaves out what the record's own fields say, so a bar stays small", () => {
    const one = jam.file.commits!.bars[9];
    expect(Object.keys(one.plan)).not.toContain("id");
    expect(Object.keys(one.plan)).not.toContain("active");
    expect(Object.keys(one.plan)).not.toContain("heard");
    expect(Object.keys(one.plan)).not.toContain("revision");
    const bytes = JSON.stringify(jam.file.commits).length / jam.file.commits!.bars.length;
    expect(bytes).toBeLessThan(900);
  });

  it("still loads a file that has none, and refuses records from a newer build", () => {
    const { commits: _gone, ...old } = jam.file;
    expect(checkSession(JSON.parse(JSON.stringify(old))).commits).toBeUndefined();
    expect(() => checkSession({ ...jam.file, commits: { ...jam.file.commits!, format: COMMITS_FORMAT + 1 } })).toThrow(/format 2/);
    expect(() => checkSession({ ...jam.file, commits: { format: COMMITS_FORMAT, bars: [{ bar: 1 }] } })).toThrow(/malformed/);
  });
});
