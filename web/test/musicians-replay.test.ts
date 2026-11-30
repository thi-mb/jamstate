// v0.7.1, increment 3c: what a session keeps of the musicians (when each note
// of the player's reached the band, what every bar's commit decided) and how a
// recording plays back: exactly, from its commit records, or again, under other
// settings, from the player's notes alone.
import { describe, expect, it, vi } from "vitest";
import { defaultBand } from "../src/core/band";
import { loadChart, type ChartJSON } from "../src/core/chart";
import { Engine, type BarPlan } from "../src/core/engine";
import { NoteTracker } from "../src/core/features";
import { getGenre } from "../src/core/genres";
import { COMMITS_FORMAT, fromSessionCommit, toSessionCommit } from "../src/core/commits";
import { exportSessionMidi } from "../src/core/midi-export";
import { buildRecap } from "../src/core/recap";
import { COMPING_VERSION, Ensemble, HARMONY_VERSION, LISTENING_VERSION, type Policies } from "../src/core/musicians";
import { LISTENING_POLICIES } from "../src/core/policies";
import { availableOf, checkSession, playTo, replaySession, SessionPlayer, SessionRecorder, type PlayerEvent, type SessionFile } from "../src/core/session";
import { r4 } from "../src/core/rand";
import type { Part } from "../src/core/types";
import { applySteps, barHashes, CHARTS, engineFor, planWithoutCommit, SONGS, type SongSpec, type Step } from "./musicians-songs";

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

  // The same riff, but each attack of the bar before the catch is heard a beat and a half late (an estimate that took its time): two of
  // the attacks the figure has due by the cutoff are not heard by it, one more than a pass may be short of.
  const delayed = (from: number, to: number): Touch => ({ available: (bar, at) => (bar >= from && bar <= to ? bar * BPB + at + 1.5 : undefined) });

  it("moves the first bar a note can shape, live and in a replay of what was recorded", async () => {
    const prompt = record({ version: LISTENING_VERSION, player: riffFrom(FIRST_BAR) });
    const late = record({ version: LISTENING_VERSION, player: riffFrom(FIRST_BAR), touch: delayed(8, 8) });
    // The riff's third pass ends on bar 9: with the bar before it heard a beat and a half late the catch has to wait for the next pass.
    expect(caught(prompt.plans)[0]).toBe(9);
    expect(caught(late.plans)[0]).not.toBe(9);
    expect(late.file.player.some((e) => e.length === 4)).toBe(true);
    const replayed = await replaySession(late.file);
    expect(replayed.mismatches).toEqual([]);
    expect(caught(replayed.plans)).toEqual(caught(late.plans));
    // The same recording with the availability taken out is a different take: the band would have heard the player at once.
    // (A file with records plays them back whatever it says of the player; asked to run the band again, or with none, it listens.)
    const stripped = { ...late.file, player: late.file.player.map((e) => [e[0], e[1], e[2]] as PlayerEvent) };
    expect(caught((await replaySession(stripped)).plans)).toEqual(caught(late.plans));
    expect(caught((await replaySession(stripped, { compare: {} })).plans)[0]).toBe(9);
    const { commits: _none, ...bare } = stripped;
    expect(caught((await replaySession(bare)).plans)[0]).toBe(9);
  });
});

// The listening band, except that keys sit bar 6 out and the bass's policy breaks down on bar 7: bars no policy of this build would play.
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

describe("what each bar decided, in the session file", () => {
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

/** What a bar left behind, as the file keeps it: the records compare by value. */
const records = (plans: BarPlan[]) => plans.map((p) => p.commit);

describe("playing a recording back exactly, from what each bar decided", () => {
  const SIX = SONGS.find((s) => s.name === "funk, all six roles")!;

  it("plays the bars no policy of this build would play: a rest, and a policy that broke", async () => {
    const jam = record({ version: LISTENING_VERSION, player: riffFrom(FIRST_BAR), policies: RESTING, bars: 16 });
    const back = await replaySession(jam.file);
    expect(back.mismatches).toEqual([]);
    expect(barHashes(back.plans)).toEqual(barHashes(jam.plans));
    expect(records(back.plans)).toEqual(records(jam.plans));
    // Played from the policies of the version, the same recording is a different band on those two bars: the records are what held them.
    const again = await replaySession(jam.file, { compare: {} });
    expect(again.differences.map((d) => d.bar)).toEqual([6, 7]);
    expect(again.differences[0].was.played).toContain("chords:rest");
    expect(again.differences[0].now.played).not.toContain("chords:rest");
    expect(again.mismatches).toEqual([]);
  });

  it("plays a whole version 4 funk session, keys and guitar sharing slots, drum catches and cues, with every bar and plan as recorded", async () => {
    const jam = record({ spec: SIX, steps: SIX.steps, version: COMPING_VERSION, player: riffFrom(FIRST_BAR), bars: 40 });
    expect(jam.plans.length).toBeGreaterThanOrEqual(30);
    expect(jam.plans.some((p) => p.commit?.played.drums === "catch")).toBe(true);
    expect(jam.plans.some((p) => p.commit?.plan.comping?.length)).toBe(true);
    expect(jam.file.controls.filter((c) => c.kind === "cue").length).toBeGreaterThanOrEqual(2);
    const back = await replaySession(jam.file);
    expect(back.mismatches).toEqual([]);
    expect(back.plans.length).toBe(jam.plans.length);
    expect(barHashes(back.plans)).toEqual(barHashes(jam.plans));
    expect(back.plans.map((p) => p.commit?.planHash)).toEqual(jam.plans.map((p) => p.commit?.planHash));
    expect(back.plans.map(planWithoutCommit)).toEqual(jam.plans.map(planWithoutCommit));
    // The records come back whole: the memory every role kept, what the band heard and which notes it played.
    expect(records(back.plans)).toEqual(records(jam.plans));
    // The band the policies make now is the one that was recorded, so running it again changes nothing.
    expect((await replaySession(jam.file, { compare: {} })).differences).toEqual([]);
  });

  it("plays every song of the suite back the same, at every version the musicians have", async () => {
    for (const spec of SONGS) {
      for (const version of [LISTENING_VERSION, COMPING_VERSION]) {
        const jam = record({ spec, steps: spec.steps, version, player: riffFrom(FIRST_BAR), bars: 40 });
        const back = await replaySession(jam.file);
        expect(back.mismatches, `${spec.name} v${version}`).toEqual([]);
        expect(records(back.plans), `${spec.name} v${version}`).toEqual(records(jam.plans));
      }
    }
  });

  it("is the same through a file: JSON and back", async () => {
    const jam = record({ version: COMPING_VERSION, player: riffFrom(FIRST_BAR), bars: 24 });
    const back = await replaySession(checkSession(JSON.parse(JSON.stringify(jam.file))));
    expect(back.mismatches).toEqual([]);
    expect(records(back.plans)).toEqual(records(jam.plans));
  });

  it("plays what was recorded when the band heard the player late, though the player's notes say otherwise", async () => {
    const late = record({ version: LISTENING_VERSION, player: riffFrom(FIRST_BAR), touch: { available: (bar, at) => (bar === 8 ? bar * BPB + at + 1 : undefined) } });
    const noMore = { ...late.file, player: late.file.player.map((e) => [e[0], e[1], e[2]] as PlayerEvent) };
    expect((await replaySession(noMore)).mismatches).toEqual([]);
    expect(caught((await replaySession(noMore)).plans)).toEqual(caught(late.plans));
  });

  it("plays a file from before the records as it always did, from the player's notes", async () => {
    const jam = record({ version: COMPING_VERSION, player: riffFrom(FIRST_BAR), bars: 24 });
    const { commits: _, ...old } = jam.file;
    const back = await replaySession(old);
    expect(back.mismatches).toEqual([]);
    expect(records(back.plans)).toEqual(records(jam.plans));
  });

  it("leaves a bar to the policies when its record isn't for the band that is playing", async () => {
    const jam = record({ version: COMPING_VERSION, player: riffFrom(FIRST_BAR), bars: 16 });
    // A lineup change that wasn't recorded: the records name roles that are no longer in the room.
    const { chords: _gone, ...without } = jam.file.band!;
    const back = await replaySession({ ...jam.file, band: without }, { bars: 12 });
    expect(back.plans.length).toBe(12);
    expect(back.plans.every((p) => p.events.every((e) => e.part !== "chords"))).toBe(true);
  });
});

describe("running a recording again under other settings", () => {
  const SIX = SONGS.find((s) => s.name === "funk, all six roles")!;
  const jam = record({ spec: SIX, steps: SIX.steps, version: COMPING_VERSION, player: riffFrom(FIRST_BAR), bars: 32 });

  it("says which bars came out differently, and how, without touching the recording", async () => {
    const before = JSON.stringify(jam.file);
    const cmp = await replaySession(jam.file, { compare: { musicians: LISTENING_VERSION } });
    expect(JSON.stringify(jam.file)).toBe(before);
    expect(cmp.mismatches).toEqual([]);
    expect(cmp.plans.length).toBe(jam.plans.length);
    expect(cmp.differences.length).toBeGreaterThan(0);
    for (const d of cmp.differences) {
      expect(d.was.hash).toBe(jam.file.bars.find((b) => b.bar === d.bar)!.hash);
      expect(d.now.hash).toBe(cmp.bars.find((b) => b.bar === d.bar)!.hash);
      expect(d.notes || d.plan).toBe(true);
    }
    // The guitar and the pad only play from version 4; version 2 keeps their groove, so their bars are the bars that moved.
    expect(cmp.differences.some((d) => d.notes)).toBe(true);
  });

  it("can run the band as it was before the musicians, or with substitutions allowed", async () => {
    const off = await replaySession(jam.file, { compare: { musicians: false } });
    expect(off.plans.every((p) => !p.commit)).toBe(true);
    expect(off.differences.length).toBeGreaterThan(0);
    const subs = await replaySession(jam.file, { compare: { substitutions: true } });
    expect(subs.plans.length).toBe(jam.plans.length);
    expect(subs.mismatches).toEqual([]);
  });

  it("does not let a recorded switch of the musicians undo the settings it is compared with", async () => {
    const switched = record({ version: LISTENING_VERSION, player: riffFrom(FIRST_BAR), bars: 20 });
    // The musicians come on at bar 8 in this one: asked to run it with them off, nothing turns them on.
    const { commits: _, musicians: __, ...bare } = switched.file;
    const file: SessionFile = { ...bare, controls: [{ at: 7, kind: "musicians", on: true, version: LISTENING_VERSION }] };
    const recorded = await replaySession(file);
    expect(recorded.plans.filter((p) => p.commit).map((p) => p.bar)[0]).toBe(8);
    const off = await replaySession(file, { compare: { musicians: false } });
    expect(off.plans.every((p) => !p.commit)).toBe(true);
    const other = await replaySession(file, { compare: { musicians: COMPING_VERSION } });
    expect(other.plans.filter((p) => p.commit).map((p) => p.bar)[0]).toBe(0);
  });
});

describe("stepping a recording the way the band met it live", () => {
  const jam = record({ version: COMPING_VERSION, player: riffFrom(FIRST_BAR), bars: 28 });
  const seeks = [1, 5, 9, 16, 23];

  it("is a seek that leaves every role's memory where playing straight through leaves it", () => {
    for (const k of seeks) {
      const player = new SessionPlayer(jam.file);
      player.fastForward(k);
      expect(player.engine.roleMemory, `seek to ${k}`).toEqual(jam.plans[k - 1].commit!.memory);
      const rest = [] as BarPlan[];
      for (let b = k; b < jam.plans.length; b++) {
        const p = player.nextBar()!;
        rest.push(p);
        player.feed((beat) => beat < (b + 1) * BPB);
      }
      expect(barHashes(rest), `seek to ${k}`).toEqual(barHashes(jam.plans.slice(k)));
      expect(records(rest), `seek to ${k}`).toEqual(records(jam.plans.slice(k)));
    }
  });

  it("does the same for a recording with no records, hearing the player's notes before the seek", () => {
    const { commits: _, ...old } = jam.file;
    for (const k of seeks) {
      const player = new SessionPlayer(old);
      player.fastForward(k);
      expect(player.engine.roleMemory, `seek to ${k}`).toEqual(jam.plans[k - 1].commit!.memory);
      const rest = [] as BarPlan[];
      for (let b = k; b < jam.plans.length; b++) {
        rest.push(player.nextBar()!);
        player.feed((beat) => beat < (b + 1) * BPB);
      }
      expect(barHashes(rest), `seek to ${k}`).toEqual(barHashes(jam.plans.slice(k)));
    }
  });
});

/** A cadence in C, looped, and a player who holds an A flat through the dominant: the band colours it, but only when it hears. */
const CADENCE: ChartJSON = {
  version: "0.2", title: "Cadence", bpm: 120, time_sig: "4/4", key: "C major", genre: "jazz", phrase_bars: 4,
  band: { drums: "brushes", bass: "upright", chords: "piano" },
  sections: [{ name: "A", bars: 4, chords: ["Dm7", "G7", "Cmaj7", "Cmaj7"] }],
  form: ["A"],
};

function cadence(bars = 16): SessionFile {
  const engine = new Engine(loadChart(CADENCE), { seed: 5, genre: getGenre("jazz"), config: { loop: true }, countIn: 0, musicians: { version: HARMONY_VERSION } });
  const rec = new SessionRecorder({ chart: CADENCE, genre: "jazz", swing: null, band: engine.band, seed: 5, countIn: 0, config: { loop: true }, leader: "none", everyBars: 1, musicians: { version: HARMONY_VERSION } });
  engine.setSubstitutions(true);
  const tracker = new NoteTracker();
  engine.listenTo(tracker);
  for (let b = 0; b < bars; b++) {
    const plan = engine.nextBar()!;
    rec.bar(plan);
    const held = plan.bar % 4 === 1 ? [[0, 68, 2]] : plan.bar % 4 === 2 ? [[0, 67, 2]] : [];
    for (const [at, note, dur] of held) {
      tracker.noteOn(plan.bar * BPB + at, note, 90);
      tracker.noteOff(plan.bar * BPB + at + dur, note);
      rec.note(plan.bar * BPB + at, note, 90);
      rec.note(plan.bar * BPB + at + dur, note, 0);
    }
  }
  return JSON.parse(JSON.stringify(rec.finish(engine))) as SessionFile;
}

describe("what a recap and an export make of a recording", () => {
  it("shows what the band performed, having heard the player as it did, whether or not the file has its records", () => {
    const file = cadence();
    const performed = file.bars.map((b) => b.performed?.join(" ") ?? null);
    expect(performed.filter(Boolean)).toHaveLength(2); // the A flat held on the second and third pass
    expect(file.bars.find((b) => b.performed)!.reason).toBe("Band coloured G7 as G7♭9");
    expect(buildRecap(file).bars.map((b) => b.performed?.join(" ") ?? null)).toEqual(performed);
    const { commits: _, ...old } = file;
    expect(buildRecap(old).bars.map((b) => b.performed?.join(" ") ?? null)).toEqual(performed);
    // The same recap as the replay's bars: one band, whoever asks for it.
    return replaySession(file).then((r) => {
      expect(r.mismatches).toEqual([]);
      expect(buildRecap(file).bars.map((b) => b.reason)).toEqual(r.bars.map((b) => b.reason));
    });
  });

  it("shows the bars no policy would play now, as they were recorded", () => {
    const jam = record({ version: LISTENING_VERSION, player: riffFrom(FIRST_BAR), policies: RESTING, bars: 12 });
    expect(buildRecap(jam.file).bars.map((b) => b.performed ?? null)).toEqual(jam.file.bars.map((b) => b.performed ?? null));
  });

  it("exports the notes the band played: the same with the records as from the player, and as recorded where they say more", () => {
    const jam = record({ version: COMPING_VERSION, player: riffFrom(FIRST_BAR), bars: 20 });
    const { commits: _, ...old } = jam.file;
    expect(exportSessionMidi(old)).toEqual(exportSessionMidi(jam.file));
    expect(exportSessionMidi(checkSession(JSON.parse(JSON.stringify(jam.file))))).toEqual(exportSessionMidi(jam.file));
    // A bar the policies of this build wouldn't play is in the export as it was recorded.
    const odd = record({ version: LISTENING_VERSION, player: riffFrom(FIRST_BAR), policies: RESTING, bars: 12 });
    const { commits: __, ...oddOld } = odd.file;
    expect(exportSessionMidi(odd.file)).not.toEqual(exportSessionMidi(oddOld));
    // And the export of a recording is the export of its band as the page played it: a catch-less hearing would play other notes.
    const cad = cadence();
    const { commits: ___, ...cadOld } = cad;
    expect(exportSessionMidi(cadOld)).toEqual(exportSessionMidi(cad));
  });
});

describe("a recording with the Studio's settings changed in it", () => {
  const SIX = SONGS.find((s) => s.name === "funk, all six roles")!;
  // The musicians come on at bar 8, drop to the listening band at 16, go off at 22 and come back at 27; substitutions are allowed from 10 to 30.
  const steps: Record<number, Step[]> = {
    ...SIX.steps,
    7: [{ musicians: COMPING_VERSION }],
    9: [{ substitutions: true }],
    15: [{ musicians: LISTENING_VERSION }],
    21: [{ musicians: false }],
    26: [{ musicians: COMPING_VERSION }],
    29: [{ substitutions: false }],
  };
  const jam = record({ spec: SIX, steps, player: riffFrom(FIRST_BAR), bars: 38 });
  const kinds = jam.file.controls.filter((c) => c.kind === "musicians" || c.kind === "substitutions");

  it("keeps each switch as a control, stamped with the last bar before it lands", () => {
    expect("musicians" in jam.file).toBe(false);
    expect(kinds).toEqual([
      { at: 7, kind: "musicians", on: true, version: COMPING_VERSION },
      { at: 9, kind: "substitutions", on: true },
      { at: 15, kind: "musicians", on: true, version: LISTENING_VERSION },
      { at: 21, kind: "musicians", on: false },
      { at: 26, kind: "musicians", on: true, version: COMPING_VERSION },
      { at: 29, kind: "substitutions", on: false },
    ]);
  });

  it("has records for the bars the musicians played and none for the bars they didn't", () => {
    const withRecords = jam.plans.filter((p) => p.commit).map((p) => p.bar);
    expect(withRecords).toEqual([...range(8, 21), ...range(27, jam.plans.length - 1)]);
    expect(jam.file.commits!.bars.map((c) => c.bar)).toEqual(withRecords);
  });

  it("plays back exactly, the band's memory crossing each switch as it did", async () => {
    const back = await replaySession(jam.file);
    expect(back.mismatches).toEqual([]);
    expect(records(back.plans)).toEqual(records(jam.plans));
    expect(barHashes(back.plans)).toEqual(barHashes(jam.plans));
  });

  it("plays back from the player alone just the same, and the engine it plays keeps the same controls", async () => {
    const { commits: _, ...old } = jam.file;
    const back = await replaySession(old);
    expect(back.mismatches).toEqual([]);
    expect(records(back.plans)).toEqual(records(jam.plans));
    expect((await replaySession(jam.file, { compare: {} })).differences).toEqual([]);
    const player = new SessionPlayer(old);
    for (let k = 0; k < jam.plans.length; k++) player.nextBar();
    expect(player.engine.controls).toEqual(jam.file.controls);
  });

  it("can start with the musicians on and substitutions allowed, as the page does, and still play back", async () => {
    const on = record({ spec: SIX, steps: SIX.steps, version: COMPING_VERSION, player: riffFrom(FIRST_BAR), bars: 20 });
    expect(on.file.musicians).toEqual({ version: COMPING_VERSION });
    const engine = engineFor({ ...SIX, steps: {} }, { musicians: { version: COMPING_VERSION } });
    engine.setSubstitutions(true);
    expect(engine.controls).toEqual([{ at: -1, kind: "substitutions", on: true }]);
    const rec = new SessionRecorder({ chart: CHARTS.funk, genre: "funk", swing: null, band: engine.band, seed: SIX.seed, countIn: SIX.countIn ?? 0, config: {}, leader: "none", everyBars: 1, musicians: { version: COMPING_VERSION } });
    const tracker = new NoteTracker();
    engine.listenTo(tracker);
    const plans: BarPlan[] = [];
    for (let b = 0; b < 12; b++) {
      const plan = engine.nextBar()!;
      plans.push(plan);
      rec.bar(plan);
    }
    const file = JSON.parse(JSON.stringify(rec.finish(engine))) as SessionFile;
    const back = await replaySession(file);
    expect(back.mismatches).toEqual([]);
    expect(records(back.plans)).toEqual(records(plans));
  });
});

describe("a recording whose commit record is damaged inside", () => {
  // The file check refuses a record with no plan, no actions or no memory at load. A record that has them but is cut short inside (a plan with
  // no slots, a chord that isn't one, no list of the roles in the bar) gets past it, and the band then plays that bar as it would live: from
  // the policies, as it does for a record that isn't the bar's, rather than the replay stopping on it.
  const damage: [string, (plan: Record<string, unknown>) => void][] = [
    ["no slots", (plan) => void delete plan.slots],
    ["slots that aren't a list", (plan) => void (plan.slots = "four beats of G7")],
    ["a slot whose chord is nothing", (plan) => void (plan.slots = [{ start: 0, dur: 4, chord: 42 }])],
    ["no list of the roles in the bar", (plan) => void delete plan.active],
    ["a plan that is not an object", (plan) => void Object.assign(plan, { active: null, slots: null, reply: 3 })],
  ];

  it.each(damage)("plays on from the policies when the record has %s, and the bar is the one that sounded", async (_name, hurt) => {
    const take = record({ player: riffFrom(FIRST_BAR), bars: 16, version: COMPING_VERSION });
    const exact = await replaySession(take.file);
    expect(exact.mismatches).toEqual([]);
    // A catch bar and an ordinary one, damaged together.
    const bars = [9, 6];
    const file = JSON.parse(JSON.stringify(take.file)) as SessionFile;
    for (const bar of bars) hurt(file.commits!.bars.find((c) => c.bar === bar)!.plan as unknown as Record<string, unknown>);
    const back = await replaySession(file);
    expect(back.plans.length).toBe(take.plans.length);
    // Nothing differs from what was played: the policies, asked again under the same controls and the same player, settle the same bars.
    expect(back.mismatches).toEqual([]);
    expect(back.plans.map((p) => p.events)).toEqual(take.plans.map((p) => p.events));
    expect(caught(back.plans)).toEqual(caught(take.plans));
  });
});

describe("a note that reaches the band a hair either side of the cutoff", () => {
  // A session keeps every beat to a ten-thousandth, so the band has to hear on that grid too: a note that arrives a hundred-thousandth after the
  // cutoff is a note the file says arrived on it, and a replay would then use what the live band didn't.
  const cutoff = engineFor({ ...TRIO, steps: {} }, { musicians: { version: COMPING_VERSION } }).cutoffFor(9);

  it("is the grid the file keeps: the cutoff is stored to a ten-thousandth of a beat, as every beat in the file is", () => {
    expect(r4(cutoff)).toBe(cutoff);
  });

  it.each([0.00001, 0.00004, 0.00006, 0.0001, -0.00001, -0.00004, -0.00006])("is heard the same live and from the file when it is %s beats after the cutoff", async (delta) => {
    const take = record({ player: riffFrom(FIRST_BAR), version: COMPING_VERSION, bars: 20, touch: { available: (bar) => (bar === 8 ? cutoff + delta : undefined) } });
    // Bar 9 is the bar the delayed attacks decide; the file has them at the beat it kept.
    expect(take.file.player.some((e) => e.length === 4 && e[3]! >= 8 * BPB)).toBe(true);
    expect((await replaySession(take.file)).mismatches).toEqual([]);
    const again = await replaySession(take.file, { compare: {} });
    expect(again.differences).toEqual([]);
  });
});

describe("a recording whose player's notes are not in the order they happened", () => {
  // The recorder writes the player's notes in the order they began, but a file that has been merged, edited or written by another tool
  // can hold them in any order, and a replay shouldn't depend on it: the band hears every note that had begun by a bar's cutoff either way.
  const byOnset = (file: SessionFile): SessionFile => ({ ...file, player: [...file.player].sort((a, b) => a[0] - b[0]) });
  /** The notes of the bars from `bar` on, in front of everything before them. */
  const laterFirst = (bar: number) => (file: SessionFile): SessionFile => ({ ...file, player: [...file.player.filter((e) => e[0] >= bar * BPB), ...file.player.filter((e) => e[0] < bar * BPB)] });
  /** Each bar's notes in reverse. */
  const barsBackwards = (file: SessionFile): SessionFile => ({ ...file, player: [...file.player].sort((a, b) => Math.floor(a[0] / BPB) - Math.floor(b[0] / BPB) || b[0] - a[0]) });
  /** In the order the band could know them: by when each note reached it, so a pitch found late comes after the notes that began after it. */
  const arrival = (file: SessionFile): SessionFile => ({ ...file, player: file.player.map((e, i) => ({ e, i })).sort((a, b) => availableOf(a.e) - availableOf(b.e) || a.i - b.i).map(({ e }) => e) });

  it.each([
    ["every note of the later bars before the earlier ones", laterFirst(6)],
    ["each bar's notes backwards", barsBackwards],
    ["the order the band could know them in, a pitch found late after the notes that began after it", arrival],
  ])("plays back exactly when the file has %s", async (_name, order) => {
    // Attacks that reach the band a third of a beat late, so the orders differ.
    const take = record({ player: riffFrom(FIRST_BAR), version: COMPING_VERSION, bars: 20, touch: { available: (bar, at) => (bar >= FIRST_BAR && at > 0.5 ? bar * BPB + at + 0.33 : undefined) } });
    expect(caught(take.plans).length).toBeGreaterThan(1);
    expect((await replaySession(byOnset(take.file))).mismatches).toEqual([]);
    const file = order(take.file);
    expect(file.player.map((e) => e[0])).not.toEqual([...file.player.map((e) => e[0])].sort((a, b) => a - b));
    const back = await replaySession(file);
    expect(back.mismatches).toEqual([]);
    expect(caught(back.plans)).toEqual(caught(take.plans));
    expect((await replaySession(file, { compare: {} })).differences).toEqual([]);
  });

  it("is the same performance whenever it is sought into", () => {
    const take = record({ player: riffFrom(FIRST_BAR), version: COMPING_VERSION, bars: 20 });
    const file = barsBackwards(take.file);
    for (const k of [3, 8, 9, 13]) {
      const player = new SessionPlayer(file);
      player.fastForward(k);
      const rest: BarPlan[] = [];
      for (let b = k; b < take.plans.length; b++) {
        rest.push(player.nextBar()!);
        player.feed((beat) => beat < (b + 1) * BPB);
      }
      expect(barHashes(rest), `seek to ${k}`).toEqual(barHashes(take.plans.slice(k)));
    }
  });
});

describe("a recording says what each role played, and the replay plays what it says", () => {
  // A replay rebuilds each role's bar from the action the record says it played. That action is the one the role's own realizer reports for
  // the bar, so rebuilding from it gives it back: the replay never plays a bar the record names one thing for and means another.
  const song = (name: string) => SONGS.find((s) => s.name === name)!;
  const spyOnReplay = () => {
    const calls: { bar: number; played: boolean }[] = [];
    const original = Ensemble.prototype.replay;
    const spy = vi.spyOn(Ensemble.prototype, "replay").mockImplementation(function (this: Ensemble, ctx, record, input) {
      const draft = original.call(this, ctx, record, input);
      calls.push({ bar: ctx.bar, played: draft !== null });
      return draft;
    });
    return { calls, done: () => spy.mockRestore() };
  };

  const cases: [string, SongSpec, number][] = [
    ["funk trio, listening", song("funk trio"), LISTENING_VERSION],
    ["funk trio, harmony", song("funk trio"), HARMONY_VERSION],
    ["funk trio, comping", song("funk trio"), COMPING_VERSION],
    ["funk, all six roles", song("funk, all six roles"), COMPING_VERSION],
    ["blues rock, all six roles", song("blues rock, all six roles"), COMPING_VERSION],
    ["jazz, all six roles", song("jazz, all six roles"), COMPING_VERSION],
    ["jazz ballad", song("jazz ballad, trading"), COMPING_VERSION],
    ["funk big band", song("funk big band, trading"), COMPING_VERSION],
  ];

  it.each(cases)("rebuilds every role's bar from the action recorded for it, %s", async (_name, spec, version) => {
    const take = record({ spec, version, player: riffFrom(FIRST_BAR), bars: 40 });
    const spy = spyOnReplay();
    try {
      const back = await replaySession(take.file);
      expect(back.mismatches).toEqual([]);
      // Every bar that has a record was rebuilt from it: none was handed back to the policies.
      expect(spy.calls.length).toBeGreaterThan(20);
      expect(spy.calls.filter((c) => !c.played).map((c) => c.bar)).toEqual([]);
      expect(back.plans.map((p) => p.commit?.played)).toEqual(take.plans.map((p) => p.commit?.played));
    } finally {
      spy.done();
    }
  });

  // What a role can't have played is no bar to rebuild: the record isn't this bar's, as one for another lineup isn't.
  const lies: [string, Part, string][] = [
    ["keys cleared a window nobody reserved", "chords", "clear"],
    ["keys gave up a slot nobody asked for", "chords", "yield"],
    ["the drums caught a phrase nobody left them", "drums", "catch"],
    ["the bass locked to a kick that wasn't there", "bass", "align"],
  ];

  it.each(lies)("won't play a bar whose record says %s", async (_what, role, action) => {
    const take = record({ player: riffFrom(FIRST_BAR), bars: 16, version: COMPING_VERSION });
    const bar = 6; // an ordinary bar: every role kept its groove
    expect(take.plans[bar]!.commit!.played[role]).toBe("keep");
    const file = JSON.parse(JSON.stringify(take.file)) as SessionFile;
    (file.commits!.bars.find((c) => c.bar === bar)!.played as Record<string, string>)[role] = action;
    const spy = spyOnReplay();
    try {
      const back = await replaySession(file);
      expect(spy.calls.filter((c) => !c.played).map((c) => c.bar)).toEqual([bar]);
      // The policies played it as they did live, and the replay says what that was, not what the record claimed.
      expect(back.plans[bar]!.commit!.played[role]).toBe("keep");
      expect(back.plans.map((p) => p.events)).toEqual(take.plans.map((p) => p.events));
    } finally {
      spy.done();
    }
  });
});

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
