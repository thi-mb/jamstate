// v0.7.1 acceptance: the rehearsal table of docs/v0.7.1-musician-policies.md
// ("Delivery and acceptance"), one describe per row, each run through the real
// engine (and, where the row says so, the real transport, session recorder,
// conductor and the readers Stage and the recap use) rather than by calling a
// policy in isolation. Assertions are on the notes the band plays, the plans
// and the records it leaves, not on what a policy said. The second half checks
// the other claims the spec and the roadmap make.
//
// What only ears can judge (the blind A/B of the hands-on gate) is not here:
// the last describe pins the setup that gate depends on (the two renders differ
// by the keys' beat four and nothing else), so the listening test is a fair one.
import { describe, expect, it } from "vitest";
import { defaultBand } from "../src/core/band";
import { loadChart, type ChartJSON } from "../src/core/chart";
import { GHOST_VEL } from "../src/core/comping";
import { Conductor, type Leader } from "../src/core/conductor";
import { DEFAULT_LOOKAHEAD, Engine, type BarPlan } from "../src/core/engine";
import { NoteTracker, UNPITCHED, type PlayedNote } from "../src/core/features";
import { FollowMeController, freeJamChart } from "../src/core/follow";
import { chordView } from "../src/core/fretboard";
import { getGenre } from "../src/core/genres";
import { DRUM } from "../src/core/groove";
import { ACCENT_VEL, COMPING_VERSION, Ensemble, HARMONY_VERSION, LISTENING_VERSION, MUSICIANS_VERSION, PASS_THROUGH_VERSION, type Draft, type Policies } from "../src/core/musicians";
import { COMPING_POLICIES, LISTENING_POLICIES } from "../src/core/policies";
import { r4 } from "../src/core/rand";
import { buildRecap } from "../src/core/recap";
import { replaySession, SessionPlayer, SessionRecorder, type SessionFile } from "../src/core/session";
import { shownChords, shownReason, stageChords } from "../src/core/shown";
import { Transport, type Sink } from "../src/core/transport";
import { displayChord, parseChord } from "../src/core/theory";
import type { NoteEvent, Part } from "../src/core/types";
import baselineJson from "./fixtures/musicians-baseline.json";
import { barHashes, CHARTS, engineFor, playSong, SONGS, type SongSpec } from "./musicians-songs";
const playSongPlans = (spec: SongSpec, extra: object | undefined) => playSong(spec, extra ?? {}).plans;

const BPB = 4;
const song = (name: string) => SONGS.find((s) => s.name === name)!;
const TRIO = song("funk trio");
const SIX = song("funk, all six roles");
const baseline = baselineJson as Record<string, string[]>;

// ───────────────────────────────────────────────────────────────── harness ──

/** One note the pretend player plays: where in the bar, how long, and the beat (from bar 0) the band can first know of it, when later than the note. */
interface Hit {
  at: number;
  dur?: number;
  note?: number;
  /** Absolute beat the band hears it, when later than the onset. */
  heard?: number;
  vel?: number;
}
type Player = (bar: number) => (Hit | number)[] | null | undefined;

/** The player's two-bar riff: bar one fills the last beat, bar two stops after beat three and leaves beat four open. */
const RIFF: number[][] = [
  [0, 0.75, 1.25, 1.5, 2, 2.75, 3.25],
  [0, 0.75, 1.25, 1.5, 2, 2.75],
];
/** A one-bar figure that leaves its last beat open. */
const ONE_BAR = [0, 0.75, 1.25, 1.5, 2, 2.75];
const FIRST_BAR = 4;
const riffFrom = (start: number): Player => (bar) => (bar >= start ? RIFF[(bar - start) % 2] : null);
const pitchOf = (at: number) => 60 + Math.round(at * 4);

interface Rig {
  spec?: SongSpec;
  /** A chart of the test's own, in place of the spec's song. */
  chart?: ChartJSON;
  genre?: string;
  seed?: number;
  lineup?: Part[];
  /** The policy version; none: the v0.7 generators, no musicians. */
  version?: number | null;
  policies?: Policies;
  player?: Player;
  bars?: number;
  loop?: boolean;
  allow?: boolean;
  /** Called once bar `bar` is prepared and the player's notes for it are in, the way the page's controls arrive between bars. */
  after?: (engine: Engine, plan: BarPlan, bar: number) => void;
  /** Called before the first bar. */
  before?: (engine: Engine) => void;
  /** The engine's own options on top. */
  engine?: Partial<ConstructorParameters<typeof Engine>[1]>;
}

interface Run {
  engine: Engine;
  plans: BarPlan[];
  tracker: NoteTracker;
  file: SessionFile;
  /** Each bar's draft by plan id: the notes as the roles wrote them on the straight grid, before swing and humanize bent them. */
  drafts: Map<string, Draft>;
}

function engineOf(r: Rig): Engine {
  const version = r.version === undefined ? MUSICIANS_VERSION : r.version;
  const base = {
    ...(version !== null ? { musicians: { version } } : {}),
    ...(r.policies ? { policies: r.policies } : {}),
    ...(r.engine ?? {}),
  };
  if (r.chart) {
    const genre = getGenre(r.genre ?? r.chart.genre ?? "jazz");
    return new Engine(loadChart(r.chart), { seed: r.seed ?? 5, genre, countIn: 0, ...(r.loop ? { config: { loop: true } } : {}), ...(r.lineup ? { band: defaultBand(r.lineup) } : {}), ...base });
  }
  const spec = { ...(r.spec ?? TRIO), ...(r.seed !== undefined ? { seed: r.seed } : {}), ...(r.lineup ? { lineup: r.lineup } : {}), steps: {} };
  return engineFor(spec, { ...(r.loop ? { config: { loop: true } } : {}), ...base });
}

/** A jam played to a pretend player the way the page feeds one, and recorded the way the page records one. */
function run(r: Rig = {}): Run {
  const engine = engineOf(r);
  const version = r.version === undefined ? MUSICIANS_VERSION : r.version;
  const rawChart = r.chart ?? CHARTS[(r.spec ?? TRIO).genre];
  const rec = new SessionRecorder({
    chart: rawChart, genre: r.genre ?? r.chart?.genre ?? (r.spec ?? TRIO).genre, swing: null, band: engine.band, seed: r.seed ?? (r.chart ? 5 : (r.spec ?? TRIO).seed), countIn: r.chart ? 0 : (r.spec ?? TRIO).countIn ?? 0,
    config: r.loop ? { loop: true } : {}, leader: "none", everyBars: 1, ...(version !== null ? { musicians: { version } } : {}),
  });
  const tracker = new NoteTracker();
  engine.listenTo(tracker);
  const drafts = new Map<string, Draft>();
  const ensemble = (engine as unknown as { ensemble: Ensemble }).ensemble;
  const draft = ensemble.draft.bind(ensemble);
  ensemble.draft = (ctx, input) => {
    const d = draft(ctx, input);
    drafts.set(d.plan.id, d);
    return d;
  };
  r.before?.(engine);
  if (r.allow) engine.setSubstitutions(true);
  const plans: BarPlan[] = [];
  for (let b = 0; b < (r.bars ?? 20); b++) {
    const plan = engine.nextBar();
    if (!plan) break;
    plans.push(plan);
    rec.bar(plan);
    for (const raw of r.player?.(plan.bar) ?? []) {
      const h: Hit = typeof raw === "number" ? { at: raw } : raw;
      const onset = plan.bar * BPB + h.at;
      const note = h.note ?? pitchOf(h.at);
      const vel = h.vel ?? 90;
      tracker.noteOn(onset, note, vel, h.heard);
      tracker.noteOff(onset + (h.dur ?? 0.2), note);
      rec.note(onset, note, vel, h.heard);
      rec.note(onset + (h.dur ?? 0.2), note, 0);
    }
    r.after?.(engine, plan, plan.bar);
  }
  return { engine, plans, tracker, drafts, file: JSON.parse(JSON.stringify(rec.finish(engine))) as SessionFile };
}

const part = (p: BarPlan, role: Part): NoteEvent[] => p.events.filter((e) => e.part === role);
const caught = (plans: BarPlan[]) => plans.filter((p) => p.commit?.played.drums === "catch").map((p) => p.bar);
const inWindow = (evs: NoteEvent[], from = 2.95, to = 4) => evs.filter((e) => e.start >= from && e.start < to);
const ringing = (evs: NoteEvent[], from = 2.95, until = 3.1) => evs.filter((e) => e.start < from && e.start + e.dur > until);
const pcs = (events: NoteEvent[]) => new Set(events.map((e) => e.note % 12));
const first = (events: NoteEvent[]) => [...events].sort((a, b) => a.start - b.start)[0];
const sixteenth = (start: number) => Math.round(start * 4) / 4 + 0;
// ────────────────────────────────────────────── 1 · funk call and answer ──

describe("rehearsal 1 · funk call and answer", () => {
  const heard = run({ spec: TRIO, player: riffFrom(FIRST_BAR) });
  const v07 = run({ spec: TRIO, version: null, player: riffFrom(FIRST_BAR) });

  it("on a later pass, drums catch the open beat, bass keeps the pocket and keys leave the catch exposed", () => {
    // Bars 4–5 and 6–7 are the first two passes; the catch comes on the third (bar 9) and again on the fourth.
    expect(caught(heard.plans).slice(0, 2)).toEqual([9, 13]);
    for (const p of heard.plans.filter((x) => x.bar < 9)) expect(p.commit!.plan.reply, `bar ${p.bar}`).toBeUndefined();
    expect(caught(v07.plans)).toEqual([]);
    for (const bar of [9, 13]) {
      const got = heard.plans[bar];
      const was = v07.plans[bar];
      // Drums: the snare answers in beat four, a roll into the next bar; the rest of the kit is the groove's.
      const snares = part(got, "drums").filter((e) => e.note === DRUM.snare && e.start > 2.9 && e.start < 4);
      expect(snares.map((e) => Math.round(e.start * 4) / 4), `bar ${bar}`).toEqual([3, 3.5, 3.75]);
      expect(part(was, "drums").filter((e) => e.note === DRUM.snare && e.start > 2.9 && e.start < 4).length).toBeLessThan(snares.length);
      // (Humanize draws its jitter in order, so a changed beat four moves later draws: the notes and the sixteenth each falls on are the groove's.)
      const before = (evs: NoteEvent[]) => evs.filter((e) => e.start < 2.9).map((e) => [e.note, sixteenth(e.start)]);
      expect(before(part(got, "drums")), `bar ${bar}`).toEqual(before(part(was, "drums")));
      // Bass: the same line, note for note, attacks where they were (an aligned kick may move one a hair).
      const bass = part(got, "bass");
      const bassWas = part(was, "bass");
      expect(bass.map((e) => e.note), `bar ${bar}`).toEqual(bassWas.map((e) => e.note));
      for (const [i, e] of bass.entries()) expect(Math.abs(e.start - bassWas[i].start)).toBeLessThan(0.06);
      // Keys: the premise is that left to their groove they play in beat four; with the drums catching, nothing starts in it and nothing rings into it.
      expect(inWindow(part(was, "chords")).length, `premise, bar ${bar}`).toBeGreaterThan(0);
      expect(inWindow(part(got, "chords")), `bar ${bar}`).toEqual([]);
      expect(ringing(part(got, "chords")), `bar ${bar}`).toEqual([]);
      expect(part(got, "chords").filter((e) => e.start < 2.9).length, `bar ${bar}`).toBeGreaterThan(0);
      expect(got.commit!.plan.reply).toEqual({ role: "drums", from: 3, to: 4 });
      expect(got.commit!.played).toMatchObject({ drums: "catch", bass: "keep", chords: "clear" });
    }
    // And for the bass in every other bar too: the whole line of the take is the v0.7 line.
    for (const p of heard.plans) expect(part(p, "bass").map((e) => e.note), `bar ${p.bar}`).toEqual(part(v07.plans[p.bar], "bass").map((e) => e.note));
  });

  it("an isolated short rest produces no solo", () => {
    // The player fills the last beat in every bar but one: a breath, once.
    const steady = (bar: number) => (bar >= FIRST_BAR ? (bar === 7 ? ONE_BAR : RIFF[0]) : null);
    const breath = run({ spec: TRIO, player: steady, bars: 28 });
    const plain = run({ spec: TRIO, version: null, player: steady, bars: 28 });
    expect(caught(breath.plans)).toEqual([]);
    for (const p of breath.plans) {
      expect(p.commit!.plan.reply, `bar ${p.bar}`).toBeUndefined();
      expect(Object.values(p.commit!.played).every((a) => a === "keep"), `bar ${p.bar}`).toBe(true);
      expect(p.commit!.plan.reason, `bar ${p.bar}`).toBeUndefined();
    }
    // The band's take is the v0.7 take, every note of it.
    expect(breath.plans.map((p) => p.events)).toEqual(plain.plans.map((p) => p.events));
  });

  it("mute drums on Stage and repeat: keys keep comping through beat four", () => {
    // The drums are muted on Stage once bar 7 is prepared (it lands on 8) and back for the fourth pass.
    const stage = (e: Engine, _p: BarPlan, bar: number) => {
      if (bar === 7) e.setStage(["drums"], []);
      if (bar === 10) e.setStage([], []);
    };
    const muted = run({ spec: TRIO, player: riffFrom(FIRST_BAR), after: stage });
    expect(muted.engine.controls.filter((c) => c.kind === "stage")).toEqual([
      { at: 7, kind: "stage", muted: ["drums"], solo: [] },
      { at: 10, kind: "stage", muted: [], solo: [] },
    ]);
    // The mute lands on the next eligible bar, and the drums are never heard in between.
    for (const p of muted.plans) expect(p.commit!.plan.heard.includes("drums"), `bar ${p.bar}`).toBe(p.bar < 8 || p.bar > 10);
    // The pass that would have been caught (bar 9) isn't: the drums are still playing, but nobody leaves them room.
    expect(heard.plans[9].commit!.played.drums).toBe("catch");
    expect(muted.plans[9].commit!.played.drums).toBe("keep");
    expect(muted.plans[9].commit!.plan.reply).toBeUndefined();
    expect(muted.plans[9].layers).toContain("drums");
    expect(part(muted.plans[9], "drums").length).toBeGreaterThan(0);
    // Keys comp through beat four exactly as the v0.7 band does, in every bar the drums are muted.
    expect(inWindow(part(v07.plans[9], "chords")).length).toBeGreaterThan(0);
    for (const bar of [8, 9, 10]) {
      expect(part(muted.plans[bar], "chords"), `bar ${bar}`).toEqual(part(v07.plans[bar], "chords"));
      expect(muted.plans[bar].events, `bar ${bar}`).toEqual(v07.plans[bar].events);
    }
    // Un-muted for the next pass, the catch is back, and so is the room.
    expect(muted.plans[13].commit!.played.drums).toBe("catch");
    expect(inWindow(part(muted.plans[13], "chords"))).toEqual([]);
  });
});

// ────────────────────────────────────────────── 2 · funk comping slots ──

describe("rehearsal 2 · funk comping slots", () => {
  const KEYS_GUITAR: Part[] = ["drums", "bass", "chords", "guitar"];
  const sounded = (events: NoteEvent[]) => new Set(events.filter((e) => e.vel >= GHOST_VEL && e.start >= -0.1 && e.start < BPB - 0.1).map((e) => sixteenth(e.start)));
  const struck = (events: NoteEvent[]) => new Set(events.filter((e) => e.start >= -0.1 && e.start < BPB - 0.1).map((e) => sixteenth(e.start)));

  it("add guitar to the trio: keys and guitar never sound the same sixteenth with the same weight", () => {
    let before = 0;
    let after = 0;
    let bars = 0;
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const older = run({ spec: TRIO, lineup: KEYS_GUITAR, seed, version: HARMONY_VERSION, bars: 60 });
      const now = run({ spec: TRIO, lineup: KEYS_GUITAR, seed, version: COMPING_VERSION, bars: 60 });
      for (let i = 0; i < now.plans.length; i++) {
        const [a, b] = [older.plans[i], now.plans[i]];
        const same = (p: BarPlan) => [...sounded(part(p, "chords"))].filter((at) => sounded(part(p, "guitar")).has(at)).length;
        before += same(a);
        after += same(b);
        bars++;
        // The plan says who owns each slot both attacked, and the notes agree.
        for (const s of b.commit!.plan.comping ?? []) {
          expect(b.commit!.played[s.yielded], `bar ${b.bar}`).toBe("yield");
          // Where both only scratched, the owner's scratch stands; otherwise the owner strikes.
          const mine = part(b, s.owner);
          expect((s.ghost ? struck(mine) : sounded(mine)).has(sixteenth(s.at)), `bar ${b.bar} ${s.kind} ${s.at}`).toBe(true);
        }
      }
    }
    expect(bars).toBeGreaterThan(300);
    // The premise: the older band sounds the same slot alike, often.
    expect(before).toBeGreaterThan(100);
    expect(after).toBe(0);
  });

  it("neither leaves a shared offbeat empty unless the plan reserved it", () => {
    // With the player's riff in the room, so a catch reserves beat four in some bars; in every bar, every step either comper wanted is sounded by someone, unless the plan reserved it.
    for (const seed of [1, 2, 3, 4]) {
      const older = run({ spec: TRIO, lineup: KEYS_GUITAR, seed, version: HARMONY_VERSION, player: riffFrom(FIRST_BAR), bars: 40 });
      const now = run({ spec: TRIO, lineup: KEYS_GUITAR, seed, version: COMPING_VERSION, player: riffFrom(FIRST_BAR), bars: 40 });
      let reserved = 0;
      for (let i = 0; i < now.plans.length; i++) {
        const reply = now.plans[i].commit!.plan.reply;
        if (reply) reserved++;
        const wanted = new Set([...struck(part(older.plans[i], "chords")), ...struck(part(older.plans[i], "guitar"))]);
        const got = new Set([...struck(part(now.plans[i], "chords")), ...struck(part(now.plans[i], "guitar"))]);
        const missing = [...wanted].filter((at) => !got.has(at) && !(reply && at >= reply.from - 0.1 && at < reply.to));
        expect(missing, `seed ${seed} bar ${i}`).toEqual([]);
        // Inside a reserved window, the compers are out of it: that is the one place a shared step may be empty.
        if (reply) for (const role of ["chords", "guitar"] as Part[]) expect(inWindow(part(now.plans[i], role), reply.from - 0.05, reply.to), `${role} bar ${i}`).toEqual([]);
      }
      expect(reserved).toBeGreaterThan(0);
    }
  });

  it("percussion drops accents under a declared drum fill", () => {
    const lineup: Part[] = ["drums", "bass", "chords", "percussion"];
    const older = run({ spec: TRIO, lineup, seed: 3, version: HARMONY_VERSION, bars: 48 });
    const now = run({ spec: TRIO, lineup, seed: 3, version: COMPING_VERSION, bars: 48 });
    // An accent is judged on the grid the role wrote it on: humanize may bend a plain stroke's velocity across the line afterwards.
    const accents = (r: Run, p: BarPlan, from: number) => (r.drafts.get(p.commit!.planId)!.events.percussion ?? []).filter((e) => e.vel >= ACCENT_VEL && e.start >= from - 1e-6);
    const fills = now.plans.filter((p) => p.kind === "play" && p.commit?.plan.fill);
    expect(fills.length).toBeGreaterThan(2);
    let premise = 0;
    for (const p of fills) {
      const { from, to } = p.commit!.plan.fill!;
      expect(to).toBe(BPB);
      // Under the fill the percussion plays its subdivision and none of its accents.
      expect(accents(now, p, from), `bar ${p.bar}`).toEqual([]);
      expect(part(p, "percussion").filter((e) => e.start >= from - 0.1).length, `bar ${p.bar}`).toBeGreaterThan(0);
      // The older band's percussion accents there, so the omission is the policy's, and the role says it thinned.
      if (accents(older, older.plans[p.bar], from).length) {
        premise++;
        expect(p.commit!.played.percussion, `bar ${p.bar}`).toBe("thin");
      }
    }
    expect(premise).toBeGreaterThan(0);
  });
});

// ──────────────────────────────────────────────────── 3 · jazz cadence ──

/** A four-bar cadence in C, looped: the dominant is in the second bar of every pass. */
const CADENCE: ChartJSON = {
  version: "0.2", title: "Cadence", bpm: 120, time_sig: "4/4", key: "C major", genre: "jazz", phrase_bars: 4,
  band: { drums: "brushes", bass: "upright", chords: "piano" },
  sections: [{ name: "A", bars: 4, chords: ["Dm7", "G7", "Cmaj7", "Cmaj7"] }],
  form: ["A"],
};
const Ab = 68;
const G = 67;
const DB7 = [61, 65, 68, 71];
const inDominant = (bar: number) => bar % 4 === 1;
const inTonic = (bar: number) => bar % 4 === 2;
/** A flat that passes in a short note and goes straight to the G, every pass. */
const passing: Player = (bar) => (inDominant(bar) ? [{ at: 0, note: Ab, dur: 0.4 }, { at: 0.5, note: G, dur: 1.5 }] : inTonic(bar) ? [{ at: 0, note: G, dur: 2 }] : []);
/** A flat held for two beats and led down to the G, every pass. */
const held: Player = (bar) => (inDominant(bar) ? [{ at: 0, note: Ab, dur: 2 }] : inTonic(bar) ? [{ at: 0, note: G, dur: 2 }] : []);
/** Db F Ab Cb voiced, then the C, every pass. */
const voiced: Player = (bar) => (inDominant(bar) ? DB7.map((note, i) => ({ at: i * 0.01, note, dur: 2 })) : inTonic(bar) ? [{ at: 0, note: 60, dur: 2 }] : []);
const symbols = (p: BarPlan) => (p.slots ?? []).map((s) => s.chord);
const before = (events: NoteEvent[], to: number) => events.filter((e) => e.start < to);
/** The first bar of the cadence's second pass the band can act on: the passes at bars 1 and 5 have been heard. */
const FIRST = 9;
const cadence = (player: Player, o: Partial<Rig> = {}) => run({ chart: CADENCE, loop: true, player, bars: 16, allow: true, ...o });

describe("rehearsal 3 · jazz cadence", () => {
  const outcomes = { passing: cadence(passing), held: cadence(held), voiced: cadence(voiced) };

  it("passing A♭, recurring held A♭ and the recurring D♭7 voicing: the performed slots, bass landing and comped notes tell the three apart", () => {
    const at = (r: Run, bar: number) => ({
      slots: symbols(r.plans[bar]),
      reference: (r.plans[bar].referenceSlots ?? []).map((s) => s.chord),
      landing: first(part(r.plans[bar], "bass")).note % 12,
      comped: [...pcs(before(part(r.plans[bar], "chords"), 3))].sort((a, b) => a - b),
    });
    for (const bar of [FIRST, 13]) {
      // Passing: the written G7, bass on G, and nothing of the A♭ in the keys.
      expect(at(outcomes.passing, bar), `passing, bar ${bar}`).toMatchObject({ slots: ["G7"], reference: [], landing: 7 });
      expect(at(outcomes.passing, bar).comped).not.toContain(8);
      // Held and heard at the same cadence on the previous pass: G7♭9, bass still on G, the A♭ over the third and the seventh.
      expect(at(outcomes.held, bar), `held, bar ${bar}`).toEqual({ slots: ["G7b9"], reference: ["G7"], landing: 7, comped: [5, 8, 11] });
      // Recurring D♭7: the band takes it for everyone, bass on D♭, the keys on D♭7's third, seventh, ninth and thirteenth.
      expect(at(outcomes.voiced, bar), `voiced, bar ${bar}`).toEqual({ slots: ["Db7"], reference: ["G7"], landing: 1, comped: [3, 5, 10, 11] });
    }
    // The bars around the cadence are the written ones in all three.
    for (const r of Object.values(outcomes)) for (const bar of [8, 10, 11]) expect(symbols(r.plans[bar]), `bar ${bar}`).toEqual(r.plans[bar].chords);
    // Each outcome says so on its commit, and the chart's own bar still says G7.
    expect(outcomes.held.plans[FIRST].commit!.plan.reason).toBe("Band coloured G7 as G7♭9");
    expect(outcomes.voiced.plans[FIRST].commit!.plan.reason).toBe("Band took G7 as D♭7");
    expect(outcomes.held.plans[FIRST].chords).toEqual(["G7"]);
    expect(outcomes.passing.plans.some((p) => p.commit!.plan.reason)).toBe(false);
  });

  it("over G7♭9 the walking bass never passes through A natural, in any seed", () => {
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const r = cadence(held, { seed, bars: 18 });
      for (const bar of [9, 13, 17]) {
        expect(symbols(r.plans[bar]), `seed ${seed} bar ${bar}`).toEqual(["G7b9"]);
        const bass = part(r.plans[bar], "bass");
        expect(bass.length).toBeGreaterThan(0);
        expect(pcs(bass).has(9), `seed ${seed} bar ${bar}`).toBe(false);
        expect(first(bass).note % 12).toBe(7);
      }
    }
  });

  it("with substitutions off, the compers play only B and F against the D♭7, and the written bass is honoured", () => {
    for (const lineup of [undefined, ["drums", "bass", "chords", "guitar", "pad"] as Part[]]) {
      const r = cadence(voiced, { allow: false, lineup });
      for (const bar of [9, 13]) {
        const p = r.plans[bar];
        expect(symbols(p), `bar ${bar}`).toEqual(["G7"]);
        expect(p.referenceSlots).toBeUndefined();
        expect(p.commit!.plan.reason).toBe(lineup ? "Keys, guitar and pad kept to the guide tones of G7" : "Keys kept to the guide tones of G7");
        for (const role of ["chords", "guitar", "pad"] as Part[]) {
          const played = before(part(p, role), 3);
          if (!lineup && role !== "chords") continue;
          expect(played.length, `${role} bar ${bar}`).toBeGreaterThan(0);
          // The tones G7 and D♭7 share, and neither the 9th nor the 13th that would sound against the player's A♭ and C♭.
          expect([...pcs(played)].every((pc) => pc === 11 || pc === 5 || (role === "pad" && [7].includes(pc))), `${role} bar ${bar}: ${[...pcs(played)]}`).toBe(true);
          expect(pcs(played).has(9) || pcs(played).has(4)).toBe(false);
        }
        // The bass keeps to the written chord: it lands on G and never takes D♭ as the root.
        expect(first(part(p, "bass")).note % 12).toBe(7);
      }
    }
    // The same player with substitutions on: the root moves, for everyone.
    expect(first(part(outcomes.voiced.plans[FIRST], "bass")).note % 12).toBe(1);
  });

  it("the conductor scores D♭7 inside when the band played D♭7, and Stage, the fretboard and the recap show it", () => {
    const { plans, tracker, engine, file } = outcomes.voiced;
    const conductor = new Conductor(engine, null);
    const inside = new Map<number, number>();
    const outsideWritten = new Map<number, number>();
    for (const plan of plans.slice(0, 14)) {
      conductor.barFinished(plan, tracker.bar(plan.bar * BPB, BPB));
      const h = conductor.heard(plan).harmony;
      inside.set(plan.bar, h.inside ?? 0);
      // The same bar scored against what was written, as a conductor without the performed slots would.
      if (plan.bar === FIRST || plan.bar === 13) {
        const c2 = new Conductor(new Engine(engine.chart, { genre: getGenre("jazz"), config: { loop: true } }), null);
        c2.barFinished({ ...plan, slots: undefined, referenceSlots: undefined }, tracker.bar(plan.bar * BPB, BPB));
        outsideWritten.set(plan.bar, c2.heard({ ...plan, slots: undefined, referenceSlots: undefined }).harmony.inside ?? 0);
      }
    }
    for (const bar of [FIRST, 13]) {
      expect(inside.get(bar), `bar ${bar}`).toBe(1);
      expect(outsideWritten.get(bar), `bar ${bar}`).toBeLessThan(1);
    }
    for (const bar of [FIRST, 13]) {
      const p = plans[bar];
      // Stage: the chord sounding, from the first beat to the last, in the sign the page shows, and the written one beside it.
      for (const beat of [0, 1.5, 3.5]) expect(stageChords(engine.chart, p, beat, plans[bar + 1], undefined).current, `bar ${bar} beat ${beat}`).toBe("D♭7");
      expect(shownChords(p)).toEqual({ chords: ["D♭7"], written: ["G7"] });
      expect(shownReason(p)).toBe("Band took G7 as D♭7");
      // The fretboard shows it, and looks ahead to what the bar before is performed as.
      expect(chordView(engine.chart, p, 1, plans[bar + 1]).chord?.symbol).toBe("Db7");
      expect(chordView(engine.chart, plans[bar - 1], 3.5, p).next?.symbol).toBe("Db7");
    }
    // The recap, built from the recorded session, names the bar and what the band played in place of the written chord.
    const recap = buildRecap(file).bars;
    for (const bar of [FIRST, 13]) expect(recap[bar]).toMatchObject({ bar, chords: ["G7"], performed: ["Db7"], reason: "Band took G7 as D♭7" });
    expect(recap[8].performed).toBeUndefined();
  });
});

// ───────────────────────────────────── 4 · chartless and split-bar harmony ──

const PITCHED: Part[] = ["bass", "chords", "guitar", "pad"];
const LINEUP: Part[] = ["drums", ...PITCHED];
/** The pitch classes of a chord symbol's tones. */
const toneSet = (symbol: string) => {
  const c = parseChord(symbol);
  return new Set(c.intervals.map((i) => (c.root + i) % 12));
};
const lowestPc = (events: NoteEvent[]) => Math.min(...events.map((e) => e.note)) % 12;

describe("rehearsal 4 · chartless and split-bar harmony", () => {
  const strum = (notes: number[]): PlayedNote[] => [0, 2].flatMap((beat) => notes.map((note, i) => ({ start: beat + i * 0.01, dur: 1.5, note, vel: 95 })));
  const A7 = [45, 52, 55, 61];
  const D7 = [50, 57, 60, 66];
  /** D7 strummed over a vamp on A7 in bars `from` to `through`. */
  const turnsTo = (from: number, through: number) => (bar: number) => (bar >= from && bar <= through ? strum(D7) : strum(A7));

  /** The way the page wires Follow Me: when bar b ends the follower hears it, and what it decides first sounds two bars on. */
  function follow(played: (bar: number) => PlayedNote[], o: { bars?: number; version?: number | null; lockAt?: number } = {}) {
    const engine = new Engine(loadChart(freeJamChart("funk", 112, "A7")), {
      seed: 9,
      genre: getGenre("funk"),
      config: { loop: true },
      countIn: 0,
      band: defaultBand(LINEUP),
      ...(o.version === null ? {} : { musicians: { version: o.version ?? MUSICIANS_VERSION } }),
    });
    const tracker = new NoteTracker();
    engine.listenTo(tracker);
    const ctrl = new FollowMeController("funk", 112);
    const seed = ctrl.observeBar(strum(A7), BPB, -1, 1);
    engine.setLiveChord(seed.chord!, seed.nextChord, seed.key?.name ?? null);
    const plans: BarPlan[] = [engine.nextBar()!];
    for (let b = 0; b < (o.bars ?? 18); b++) {
      plans.push(engine.nextBar()!);
      if (b === o.lockAt) ctrl.setLocked(true);
      const notes = played(b);
      for (const n of notes) {
        tracker.noteOn(b * BPB + n.start, n.note, 90);
        tracker.noteOff(b * BPB + n.start + n.dur, n.note);
      }
      const st = ctrl.observeBar(notes, BPB, b, engine.upcomingBar - b);
      if (st.chord) engine.setLiveChord(st.chord, st.nextChord, st.key?.name ?? null);
    }
    return { plans, engine };
  }
  const chordsOf = (plans: BarPlan[]) => plans.map((p) => p.chords[0]);

  for (const through of [7, 11]) {
    it(`open loop: strums of D7 recurring through bar ${through} pivot every pitched role to D7 at bar ${through + 2}, together`, () => {
      const { plans } = follow(turnsTo(through - 1, through), { bars: through + 6 });
      expect(chordsOf(plans).indexOf("D7")).toBe(through + 2);
      expect(chordsOf(plans).slice(0, through + 2).every((c) => c === "A7")).toBe(true);
      // The band plays what the follower accepted and the bar says nothing different.
      for (const p of plans) {
        expect(symbols(p)).toEqual(p.chords);
        expect(p.referenceSlots).toBeUndefined();
      }
      for (const role of PITCHED) {
        const was = part(plans[through + 1], role).filter((e) => e.start < 3);
        const is = part(plans[through + 2], role).filter((e) => e.start < 3);
        expect(was.length, role).toBeGreaterThan(0);
        expect(is.length, role).toBeGreaterThan(0);
        // A7 up to the bar and D7 from it: its tones, and nothing of the other chord's third.
        for (const e of was) expect(toneSet("A7").has(e.note % 12) || [2, 11].includes(e.note % 12), `${role} before`).toBe(true);
        for (const e of is) expect(toneSet("D7").has(e.note % 12) || [4, 11].includes(e.note % 12), `${role} at`).toBe(true);
      }
      // The bass is on D the moment the chord is, the keys' third is F sharp, and the previous bar's bass was on A.
      expect(lowestPc(part(plans[through + 2], "bass").filter((e) => e.start < 0.5))).toBe(2);
      expect(lowestPc(part(plans[through + 1], "bass").filter((e) => e.start < 0.5))).toBe(9);
      expect(pcs(before(part(plans[through + 2], "chords"), 3)).has(6)).toBe(true);
    });

    it(`the same strums move the same bar at the pre-change policies and with the musicians off (bar ${through + 2})`, () => {
      const base = chordsOf(follow(turnsTo(through - 1, through), { bars: through + 6, version: null }).plans);
      for (const version of [PASS_THROUGH_VERSION, LISTENING_VERSION, HARMONY_VERSION, MUSICIANS_VERSION]) {
        expect(chordsOf(follow(turnsTo(through - 1, through), { bars: through + 6, version }).plans), `version ${version}`).toEqual(base);
      }
    });
  }

  it("locked loop: whatever the player strums, A7 stays, and the bass stays on A", () => {
    const { plans } = follow(turnsTo(8, 13), { lockAt: 4 });
    expect(chordsOf(plans).every((c) => c === "A7")).toBe(true);
    expect(plans.every((p) => symbols(p).join() === "A7")).toBe(true);
    for (const p of plans.slice(8)) {
      expect(part(p, "bass").filter((e) => e.start < 0.5).every((e) => e.note % 12 === 9)).toBe(true);
      // The compers hold A7's third and nothing of D7's.
      expect(pcs(before(part(p, "chords"), 3)).has(6)).toBe(false);
    }
  });

  it("open against locked over the same D7 strums: only the open loop ever sounds D7", () => {
    const open = follow(turnsTo(8, 13), { lockAt: undefined });
    const locked = follow(turnsTo(8, 13), { lockAt: 4 });
    expect(chordsOf(open.plans)).toContain("D7");
    expect(chordsOf(locked.plans)).not.toContain("D7");
    // Before the first strums reach the band, the two takes are the same bars note for note (to the sixteenth).
    for (const bar of [0, 1, 2, 3]) {
      const q = (p: BarPlan) => p.events.map((e) => [e.part, e.note, sixteenth(e.start)]);
      expect(q(open.plans[bar]), `bar ${bar}`).toEqual(q(locked.plans[bar]));
    }
    // And the band's slots in the bars it moved are the follower's chord, with no substitution on top of it.
    const moved = open.plans.filter((p) => p.chords[0] === "D7");
    expect(moved.length).toBeGreaterThan(0);
    for (const p of moved) expect(p.commit?.plan.reason).toBeUndefined();
  });

  it("a single E going by keeps A7, and the bass on A", () => {
    const single = (note: number): PlayedNote[] => [0, 2].map((beat) => ({ start: beat, dur: 0.85, note, vel: 92 }));
    const { plans } = follow((bar) => (bar === 10 ? single(64) : strum(A7)));
    expect(plans.every((p) => p.chords.join() === "A7" && symbols(p).join() === "A7")).toBe(true);
    for (const p of plans.slice(10)) expect(lowestPc(part(p, "bass").filter((e) => e.start < 0.5))).toBe(9);
  });

  // ── a bar with two chords ──
  // Every bar splits at beat 2; the first bar's second chord and the second bar's first both carry an explicit slash bass.
  const SPLIT = (genre: string): ChartJSON => ({
    version: "0.2", title: "Split", bpm: 100, time_sig: "4/4", key: "C major", genre, phrase_bars: 4,
    sections: [{ name: "A", bars: 4, chords: ["Dm7 G7/B", "Cmaj7/E Am7", "Fmaj7 G7", "C"] }],
    form: ["A"],
  });
  /** What a chord is made of for the comping parts: its tones, and the extensions the packs add. */
  const allowed = (symbol: string) => {
    const c = parseChord(symbol);
    const tones = c.intervals.map((i) => c.root + i);
    const minor = c.intervals.includes(3) && !c.intervals.includes(4);
    return new Set([...tones, c.root + 2, c.root + (minor ? 5 : 9)].map((n) => n % 12));
  };

  for (const genre of ["jazz", "funk"]) {
    const r = run({ chart: SPLIT(genre), genre, lineup: LINEUP, bars: 4, loop: true });

    it(`every pitched role plays its slot's chord, on both sides of the boundary (${genre})`, () => {
      for (const p of r.plans) {
        expect(p.slots!.length).toBe(p.chords.length);
        for (const role of PITCHED) {
          const events = part(p, role);
          expect(events.length, `${role} bar ${p.bar}`).toBeGreaterThan(0);
          for (const slot of p.slots!) {
            // What starts inside the slot, except its last beat, where a hit may push the next chord early and the bass may approach it.
            const inside = events.filter((e) => e.start >= slot.start - 0.1 && e.start < slot.start + slot.dur - (slot.start + slot.dur < BPB ? 1.1 : 0.6));
            const ok = allowed(slot.chord);
            for (const e of inside) {
              const slash = role === "bass" && parseChord(slot.chord).bass === e.note % 12;
              expect(ok.has(e.note % 12) || slash, `${genre} bar ${p.bar} ${role}: ${e.note % 12} at ${e.start.toFixed(2)} in ${slot.chord}`).toBe(true);
            }
          }
        }
      }
    });

    it(`the bass is on the explicit slash note of its slot (${genre})`, () => {
      const lowest = (p: BarPlan, from: number, to: number) => part(p, "bass").filter((e) => e.start >= from - 0.1 && e.start < to).sort((a, b) => a.start - b.start)[0];
      expect(lowest(r.plans[0], 2, 4).note % 12).toBe(11); // G7/B
      expect(lowest(r.plans[1], 0, 2).note % 12).toBe(4); //  Cmaj7/E
      expect(lowest(r.plans[1], 2, 4).note % 12).toBe(9); //  Am7
      expect(lowest(r.plans[2], 2, 4).note % 12).toBe(7); //  G7
    });

    it(`nothing of the first chord sounds on into the second, except a common tone the pad sustains on purpose (${genre})`, () => {
      let sustained = 0;
      for (const p of r.plans) {
        const boundary = p.slots!.length > 1 ? p.slots![1].start : null;
        if (boundary === null) continue;
        const next = toneSet(p.slots![1].chord);
        for (const role of ["chords", "guitar", "pad"] as Part[]) {
          for (const e of part(p, role)) {
            if (e.start >= boundary - 0.1 || e.start + e.dur <= boundary + 0.15) continue;
            // The spec's pad row: "sustain a common tone". Only the pad may carry one across, and only a tone of the chord it lands on.
            expect(role, `bar ${p.bar} ${e.note % 12} at ${e.start.toFixed(2)}`).toBe("pad");
            expect(next.has(e.note % 12), `bar ${p.bar}: pad's ${e.note % 12} is not in ${p.slots![1].chord}`).toBe(true);
            sustained++;
          }
        }
      }
      // The Dm7 to G7/B change shares D and F, and the pad ties them.
      expect(sustained).toBeGreaterThan(0);
    });

    it(`Stage, the fretboard and the recap read the slots of the bar, both sides of the boundary (${genre})`, () => {
      const p = r.plans[0];
      expect(stageChords(r.engine.chart, p, 0, r.plans[1], undefined).current).toBe("Dm7");
      expect(stageChords(r.engine.chart, p, 3, r.plans[1], undefined).current).toBe("G7/B");
      expect(chordView(r.engine.chart, p, 0.5, r.plans[1]).chord?.symbol).toBe("Dm7");
      expect(chordView(r.engine.chart, p, 2.5, r.plans[1]).chord?.symbol).toBe("G7/B");
      expect(chordView(r.engine.chart, p, 3.5, r.plans[1]).next?.symbol).toBe("Cmaj7/E");
    });
  }
});

// ───────────────────────────────────────────── 5 · lineup and authority ──

const SIX_ROLES: Part[] = ["drums", "bass", "chords", "guitar", "pad", "percussion"];
const NAMES: Record<Part, string> = { drums: "Drums", bass: "Bass", chords: "Keys", guitar: "Guitar", pad: "Pad", percussion: "Percussion" } as Record<Part, string>;
const MOTIF = [0, 1, 2, 3.5, 4.5, 6].map((t, i) => ({ start: t, dur: 0.4, note: 60 + [0, 4, 7, 5, 2, 0][i], vel: 90 }));

describe("rehearsal 5 · lineup and authority", () => {
  const lineups: [string, Part[]][] = [
    ["every role", SIX_ROLES],
    ["no keys", SIX_ROLES.filter((p) => p !== "chords")],
    ["no drums", SIX_ROLES.filter((p) => p !== "drums")],
    ["neither keys nor drums", SIX_ROLES.filter((p) => p !== "drums" && p !== "chords")],
  ];

  for (const [name, lineup] of lineups) {
    it(`${name}: only the roles in the band play, are recorded, are named, or reserve the beat`, () => {
      for (const seed of [1, 2, 3]) {
        const r = run({ spec: SIX, lineup, seed, player: riffFrom(FIRST_BAR), bars: 24 });
        const absent = SIX_ROLES.filter((p) => !lineup.includes(p));
        for (const p of r.plans) {
          expect(p.lineup, `seed ${seed} bar ${p.bar}`).toEqual(lineup);
          expect(new Set(p.events.map((e) => e.part)).size).toBeGreaterThan(0);
          // (The count-in's sticks click even with the drums sitting out, so the count-in bar is the one bar of the band that has a drummer.)
          if (p.kind !== "count_in") {
            for (const e of p.events) expect(lineup, `${e.part} at bar ${p.bar}`).toContain(e.part);
            for (const role of Object.keys(p.commit!.played) as Part[]) expect(lineup, `played ${role} at bar ${p.bar}`).toContain(role);
            for (const role of Object.keys(p.commit!.memory) as Part[]) expect(lineup, `memory of ${role} at bar ${p.bar}`).toContain(role);
          }
          const reply = p.commit!.plan.reply;
          if (reply) {
            // Only the roles that can answer, only if they are there, only with their groove playing.
            expect(["drums", "chords"], `bar ${p.bar}`).toContain(reply.role);
            expect(lineup).toContain(reply.role);
            expect(p.layers).toContain(reply.role);
          }
          // The plan's reason never names a role that isn't in the band.
          for (const role of absent) expect(p.commit!.plan.reason ?? "", `bar ${p.bar}: ${role}`).not.toContain(NAMES[role]);
        }
        const catches = caught(r.plans);
        if (lineup.includes("drums")) {
          expect(catches.slice(0, 3), `seed ${seed}`).toEqual([9, 13, 17]);
          // Every comper in the band clears the beat (the keys, guitar and pad), whoever else is there.
          for (const bar of catches) {
            for (const role of ["chords", "guitar", "pad"] as Part[]) {
              if (!lineup.includes(role)) continue;
              expect(inWindow(part(r.plans[bar], role)), `seed ${seed} ${role} bar ${bar}`).toEqual([]);
              expect(ringing(part(r.plans[bar], role)), `seed ${seed} ${role} bar ${bar} ringing`).toEqual([]);
            }
            const named = ["chords", "guitar", "pad"].filter((x) => lineup.includes(x as Part)).map((x, i) => (i ? NAMES[x as Part].toLowerCase() : NAMES[x as Part]));
            const sentence = named.length > 1 ? `${named.slice(0, -1).join(", ")} and ${named[named.length - 1]}` : named[0];
            expect(r.plans[bar].commit!.plan.reason).toBe(`${sentence} left beat four to the drums`);
          }
        } else {
          // Nobody to answer: no catch, no reserved beat, no reason, and nothing cleared for one. What the compers still do
          // between themselves (a yield, a release) is the comping slots' and not the drums'.
          expect(catches).toEqual([]);
          for (const p of r.plans) {
            expect(p.commit!.plan.reply).toBeUndefined();
            expect(p.commit!.plan.reason).toBeUndefined();
            for (const [role, a] of Object.entries(p.commit!.played)) expect(["keep", "yield", "release"], `bar ${p.bar} ${role}`).toContain(a);
            expect(p.commit!.played.chords ?? "keep").not.toBe("clear");
          }
          expect(r.plans.every((p) => p.commit!.played.bass === "keep")).toBe(true);
        }
      }
    });
  }

  it("a role muted on Stage is not heard, so it neither reserves the beat nor is named in the reason", () => {
    const stage = (muted: Part[]) => (e: Engine, _p: BarPlan, bar: number) => {
      if (bar === 7) e.setStage(muted, []);
    };
    const keysOut = run({ spec: SIX, player: riffFrom(FIRST_BAR), bars: 20, after: stage(["chords"]) });
    for (const bar of [9, 13, 17]) {
      expect(keysOut.plans[bar].commit!.played.drums, `bar ${bar}`).toBe("catch");
      expect(keysOut.plans[bar].commit!.plan.reason, `bar ${bar}`).toBe("Guitar and pad left beat four to the drums");
    }
    // Drums and keys both muted: the guitar and the pad hear nobody answer, so there is nothing to clear.
    const bothOut = run({ spec: SIX, player: riffFrom(FIRST_BAR), bars: 20, after: stage(["drums", "chords"]) });
    for (const p of bothOut.plans.filter((x) => x.bar >= 9)) {
      expect(p.commit!.plan.reply, `bar ${p.bar}`).toBeUndefined();
      expect(p.commit!.plan.reason, `bar ${p.bar}`).toBeUndefined();
    }
  });

  it("a break cue beats a leader's build: the drums are out of the bars it takes, no riser sounds, and nothing is reserved", () => {
    const control = (e: Engine, _p: BarPlan, bar: number) => {
      if (bar !== 8) return;
      // The leader builds, and the player cues a break, in the same bar.
      e.submit([{ move: "set_intensity", value: 0.95, reason: "build" }, { move: "fire_stinger", stinger: "riser", reason: "build" }], "leader");
      e.cue("drums_break");
    };
    const brk = run({ spec: TRIO, player: riffFrom(FIRST_BAR), bars: 20, after: control });
    const plain = run({ spec: TRIO, player: riffFrom(FIRST_BAR), bars: 20 });
    expect(plain.plans[9].commit!.played.drums).toBe("catch");
    const taken = brk.plans.filter((p) => p.bar >= 9 && !p.layers.includes("drums"));
    expect(taken.map((p) => p.bar)).toEqual([9, 10, 11]);
    for (const p of taken) {
      expect(part(p, "drums"), `bar ${p.bar}`).toEqual([]);
      expect(p.stingers, `bar ${p.bar}`).toEqual([]);
      expect(p.commit!.played.drums).toBeUndefined();
      expect(p.commit!.plan.reply).toBeUndefined();
      expect(p.commit!.plan.reason).toBeUndefined();
      // The keys play their groove through it, as the v0.7 band would: nothing was reserved.
      expect(p.commit!.played.chords).toBe("keep");
    }
    // The leader's build was taken as a request (it moves the level), the cue is the one that rules the bars.
    const record = brk.plans[9].moves.map((m) => [m.label, m.status]);
    expect(record).toContainEqual(["cue: drums/perc break", "applied"]);
    // The bar the break ends on hands the drums back with a crash, not a catch.
    expect(brk.plans[12].layers).toContain("drums");
    expect(brk.plans[12].stingers).toContain("crash");
    expect(brk.plans[12].commit!.plan.reply).toBeUndefined();
    expect(part(brk.plans[12], "drums").length).toBeGreaterThan(0);
    // The take replays exactly.
    return replaySession(brk.file).then((rp) => expect(rp.mismatches).toEqual([]));
  });

  it("entering and leaving a trade: no catch while the band trades, the soloist's bars are the soloist's, the catch returns afterwards", () => {
    const control = (e: Engine, _p: BarPlan, bar: number) => {
      if (bar === 9) {
        e.setTrading(true);
        e.setSolo({ part: "chords", from: 11, bars: 2, motif: MOTIF });
      }
      if (bar === 13) e.setTrading(false);
    };
    const trade = run({ spec: TRIO, player: riffFrom(FIRST_BAR), bars: 20, after: control });
    const v1 = run({ spec: TRIO, version: PASS_THROUGH_VERSION, player: riffFrom(FIRST_BAR), bars: 20, after: control });
    // Before it: bar 9 is a catch. The trading bars: bar 13 would have been one, and isn't.
    expect(caught(trade.plans).filter((b) => b <= 20)).toEqual([9, 15, 17]);
    expect(trade.plans.filter((p) => p.trading).map((p) => p.bar)).toEqual([10, 11, 12, 13]);
    for (const p of trade.plans.filter((x) => x.trading)) {
      expect(p.commit!.plan.reply, `bar ${p.bar}`).toBeUndefined();
      expect(p.commit!.plan.reason, `bar ${p.bar}`).toBeUndefined();
    }
    expect(trade.plans[13].commit!.played).toEqual({ drums: "keep", bass: "keep", chords: "keep" });
    // The soloist's bars (11 and 12) are the keys' solo with no gap cut out of them, the same notes the pass-through band plays.
    expect(trade.plans.filter((p) => p.solo?.part === "chords").map((p) => p.bar)).toEqual([11, 12]);
    for (const bar of [11, 12]) {
      expect(part(trade.plans[bar], "chords"), `bar ${bar}`).toEqual(part(v1.plans[bar], "chords"));
      expect(part(trade.plans[bar], "drums").length).toBeGreaterThan(0);
    }
    // Leaving: the bar the trade ends on is an ordinary bar, and the answer is back within a pass.
    expect(trade.plans[14].trading).toBe(false);
    expect(trade.plans[15].commit!.played.drums).toBe("catch");
    expect(inWindow(part(trade.plans[15], "chords"))).toEqual([]);
    // The band still plays the bars the trade didn't touch as the pass-through band would (the drums' beat, the bass).
    for (const bar of [8, 10, 14, 16]) expect(part(trade.plans[bar], "bass").map((e) => e.note), `bar ${bar}`).toEqual(part(v1.plans[bar], "bass").map((e) => e.note));
  });

  it("cueing an ending: the bar before still answers, the ending bar claims nothing and plays the final hit, and the song stops", () => {
    const end = run({ spec: TRIO, player: riffFrom(FIRST_BAR), bars: 24, after: (e, _p, bar) => { if (bar === 8) e.cue("end_song"); } });
    expect(end.plans.map((p) => p.kind).slice(8)).toEqual(["play", "play", "play", "ending"]);
    expect(end.plans.length).toBe(12);
    // Bar 9 is a catch, with the ending still pending on it; bar 10 is plain.
    expect(end.plans[9].commit!.played.drums).toBe("catch");
    expect(end.plans[9].moves.map((m) => [m.label, m.status])).toContainEqual(["cue: end song", "pending"]);
    const ending = end.plans[11];
    expect(ending.moves.map((m) => [m.label, m.status])).toContainEqual(["end_song", "applied"]);
    expect(ending.commit!.plan.reply).toBeUndefined();
    expect(ending.commit!.plan.reason).toBeUndefined();
    expect(Object.values(ending.commit!.played).every((a) => a === "keep")).toBe(true);
    // The final hit is on the downbeat of the bar.
    expect(part(ending, "drums").some((e) => e.start < 0.1)).toBe(true);
    // And the whole bar is the ending's, not a groove cut for a catch the ending doesn't have: the same bar as the v0.7 band plays.
    const old = run({ spec: TRIO, version: null, player: riffFrom(FIRST_BAR), bars: 24, after: (e, _p, bar) => { if (bar === 8) e.cue("end_song"); } });
    expect(ending.events).toEqual(old.plans[11].events);
    return replaySession(end.file).then((rp) => expect(rp.mismatches).toEqual([]));
  });
});

// ─────────────────────────────────────────────── 6 · cutoff and fallback ──

/** The funk six-piece on the page's scheduler: a fake clock ticked every 25 ms, the player's notes reaching the band a moment after they sound. */
const TICK = 0.025;
const ARRIVES = 0.04;
/** A bar's commit deadline on the clock: the start of the last beat of the bar before it, less the lookahead. */
const deadlineOf = (bar: number, lookahead: number, spb: number) => (bar - 1) * BPB * spb + (BPB - 1) * spb - lookahead;

interface Live {
  file: SessionFile;
  lateNotes: number;
  worst: number;
  plans: BarPlan[];
  engine: Engine;
  tracker: NoteTracker;
  commits: { bar: number; late: number; cutoff: number | undefined; nominal: number; fallbacks: Record<string, string> }[];
}

interface LiveOptions {
  bars?: number;
  stalls?: { bar: number; ticks: number }[];
  policies?: Policies;
  version?: number | null;
  /** The jazz cadence with the player voicing D♭7 over its dominant, substitutions allowed, in place of the funk six-piece and its riff. */
  cadence?: Part[];
  /** The page's controls, pressed as bar `plan.bar` is committed (they land on the next bar). */
  controls?: (engine: Engine, plan: BarPlan) => void;
}

function live(o: LiveOptions = {}): Live {
  const bars = o.bars ?? 34;
  const version = o.version === undefined ? MUSICIANS_VERSION : o.version;
  const spb = o.cadence ? 60 / 120 : 60 / 112; // the chart's tempo: a beat in seconds
  const spec = { ...SIX, steps: {} };
  const engine = o.cadence
    ? engineOf({ chart: CADENCE, loop: true, lineup: o.cadence, version, ...(o.policies ? { policies: o.policies } : {}) })
    : engineFor(spec, { config: { loop: true }, ...(version !== null ? { musicians: { version } } : {}), ...(o.policies ? { policies: o.policies } : {}) });
  if (o.cadence) engine.setSubstitutions(true);
  const tracker = new NoteTracker();
  engine.listenTo(tracker);
  const rec = new SessionRecorder({
    chart: o.cadence ? CADENCE : CHARTS[spec.genre], genre: o.cadence ? "jazz" : spec.genre, swing: null, band: engine.band, seed: o.cadence ? 5 : spec.seed, countIn: o.cadence ? 0 : spec.countIn ?? 0,
    config: { loop: true }, leader: "none", everyBars: 1, ...(version !== null ? { musicians: { version } } : {}),
  });
  let now = 0;
  const sink: Sink = { play: () => {}, panic: () => {} };
  const committed: { bar: number; startBeat: number; at: number; cutoff: number | undefined; fallbacks: Record<string, string> }[] = [];
  const plans: BarPlan[] = [];
  const t = new Transport(
    engine,
    { now: () => now },
    sink,
    {
      onCommit: (plan, startBeat) => {
        plans.push(plan);
        committed.push({ bar: plan.bar, startBeat, at: now, cutoff: plan.commit?.cutoff, fallbacks: { ...(plan.commit?.fallbacks ?? {}) } });
        rec.bar(plan);
        o.controls?.(engine, plan);
      },
    },
    { lookahead: DEFAULT_LOOKAHEAD, startDelay: 0 },
  );
  const played: { beat: number; note: number; on: boolean }[] = [];
  for (let bar = o.cadence ? 0 : FIRST_BAR; bar < bars + 2; bar++) {
    const hits: Hit[] = o.cadence ? ((voiced(bar) ?? []) as Hit[]) : RIFF[(bar - FIRST_BAR) % 2].map((at) => ({ at, dur: 0.2, note: pitchOf(at) }));
    for (const h of hits) played.push({ beat: bar * BPB + h.at, note: h.note!, on: true }, { beat: bar * BPB + h.at + (h.dur ?? 0.2), note: h.note!, on: false });
  }
  played.sort((a, b) => a.beat - b.beat);
  let next = 0;
  const feed = () => {
    while (next < played.length && now >= t.timeAt(played[next].beat) + ARRIVES) {
      const n = played[next++];
      const available = Math.max(n.beat, t.beatAt(now));
      if (n.on) tracker.noteOn(n.beat, n.note, 90, available);
      else tracker.noteOff(n.beat, n.note, available);
      rec.note(n.beat, n.note, n.on ? 90 : 0, available);
    }
  };
  const stalls = (o.stalls ?? []).map((st) => {
    const firstTick = Math.ceil(deadlineOf(st.bar, t.lookahead, spb) / TICK - 1e-9);
    return { from: firstTick, to: firstTick + st.ticks };
  });
  t.start();
  for (let i = 1; i * TICK < bars * BPB * spb; i++) {
    now = i * TICK;
    if (stalls.some((st) => i >= st.from && i < st.to)) continue; // the main thread is busy: no tick, and nothing reaches the band
    feed();
    t.tick();
  }
  t.stop();
  return {
    file: JSON.parse(JSON.stringify(rec.finish(engine))) as SessionFile,
    lateNotes: t.lateness.notes,
    worst: t.lateness.worst,
    plans,
    engine,
    tracker,
    commits: committed.map((c) => ({ bar: c.bar, late: c.at - (t.timeAt(c.startBeat - 1) - t.lookahead), cutoff: c.cutoff, nominal: engine.cutoffFor(c.bar), fallbacks: c.fallbacks })),
  };
}

/** A role's policy that says what it would have said, except in the bar the test breaks it in. */
const breaking = (own: Policies): Policies => ({
  ...own,
  bass: (s, m) => {
    if (s.bar === 14) throw new Error("boom");
    return own.bass!(s, m);
  },
  chords: (s, m) => {
    const got = own.chords!(s, m);
    return s.bar === 18 && got ? { ...got, bar: s.bar - 1 } : got;
  },
  guitar: (s, m) => (s.bar === 22 ? null : own.guitar!(s, m)),
});
const allBreak: Policies = Object.fromEntries(SIX_ROLES_FOR_POLICIES().map((r) => [r, () => { throw new Error("boom"); }]));
function SIX_ROLES_FOR_POLICIES(): Part[] {
  return ["drums", "bass", "chords", "guitar", "pad", "percussion"];
}

describe("rehearsal 6 · cutoff and fallback", () => {
  // ── the same observation on either side of the cutoff ──
  const cutoff9 = run({ spec: TRIO, bars: 1 }).engine.cutoffFor(9);
  /** The riff, with every attack of bar 8 (the pass the third catch rests on) reaching the band just either side of bar 9's cutoff. */
  const heardAround = (delta: number): Player => (bar) => (bar === 8 ? RIFF[0].map((at) => ({ at, heard: cutoff9 + delta })) : riffFrom(FIRST_BAR)(bar));
  const prompt = run({ spec: TRIO, player: riffFrom(FIRST_BAR), bars: 20 });
  const inside = run({ spec: TRIO, player: heardAround(-0.001), bars: 20 });
  const outside = run({ spec: TRIO, player: heardAround(+0.001), bars: 20 });

  it("a note whose onset is before the cutoff counts if it is heard by it, and not a hair after: the first affected bar moves", () => {
    // The cutoff is the commit deadline: the start of the last beat of the bar before, less the lookahead, at the tempo of that bar.
    expect(cutoff9).toBe(r4(9 * BPB - 1 - (DEFAULT_LOOKAHEAD * 112) / 60));
    expect(caught(prompt.plans).slice(0, 2)).toEqual([9, 13]);
    expect(caught(inside.plans).slice(0, 2)).toEqual([9, 13]);
    // Every attack of bar 8 has its onset before the cutoff; with the band hearing them 2 ms later than the nearest side, bar 9 cannot use them.
    expect(RIFF[0].filter((at) => 8 * BPB + at < cutoff9).length).toBeGreaterThan(5);
    expect(caught(outside.plans)[0]).toBeGreaterThan(9);
    // Only the bars from 9 differ: the bars the delayed notes hadn't reached are the bars as prepared on time.
    for (let bar = 0; bar < 9; bar++) expect(outside.plans[bar].events, `bar ${bar}`).toEqual(inside.plans[bar].events);
    expect(outside.plans[9].events).not.toEqual(inside.plans[9].events);
    // The plans say what the band could hear: the same cutoff on both sides, the evidence differs.
    expect(outside.plans[9].commit!.cutoff).toBe(inside.plans[9].commit!.cutoff);
    expect(outside.plans[9].commit!.evidence).not.toEqual(inside.plans[9].commit!.evidence);
  });

  it("is the same in the recording, played back exactly, and in a comparison replay that has the band listen again", async () => {
    for (const take of [inside, outside]) {
      expect((await replaySession(take.file)).mismatches).toEqual([]);
      const again = await replaySession(take.file, { compare: {} });
      // Run again from the player's notes alone, the band is the band that was recorded: it catches on the same bars, and no bar differs.
      expect(caught(again.plans)).toEqual(caught(take.plans));
      expect(again.differences).toEqual([]);
      expect(again.plans.map((p) => p.commit!.planHash)).toEqual(take.plans.map((p) => p.commit!.planHash));
    }
    // The availability is in the file only where it was later than the note, and it is what moved the bar.
    expect(outside.file.player.filter((e) => e.length === 4).length).toBeGreaterThan(5);
    const stripped = { ...outside.file, player: outside.file.player.map((e) => [e[0], e[1], e[2]] as [number, number, number]) };
    expect(caught((await replaySession(stripped as SessionFile, { compare: {} })).plans)[0]).toBe(9);
  });

  // ── a missing role, a stale draft, a deadline missed, on the page's scheduler ──
  const plain = live({ policies: breaking(COMPING_POLICIES) });
  const stalled = live({ policies: breaking(COMPING_POLICIES), stalls: [{ bar: 20, ticks: 3 }] });

  it("a role with no answer, a stale one and a broken one play their groove on time, and no note is late", () => {
    for (const take of [plain, stalled]) {
      expect(take.lateNotes).toBe(0);
      expect(take.commits.filter((c) => Object.keys(c.fallbacks).length).map((c) => [c.bar, c.fallbacks])).toEqual([
        [14, { bass: "policy_failed" }],
        [18, { chords: "stale" }],
        [22, { guitar: "no_intention" }],
      ]);
      for (const bar of [14, 18, 22]) {
        const commit = take.plans[bar].commit!;
        const role = Object.keys(commit.fallbacks!)[0] as Part;
        // Its groove, "keep"; or, where it shares the comping slots with a role that owns one, the supporting rhythm those slots give it.
        expect(["keep", "yield"], `${role} at bar ${bar}`).toContain(commit.played[role]);
        expect(take.plans[bar].repeated, `bar ${bar}`).toEqual([]);
        // The role is heard in the bar: its groove, not a gap.
        expect(part(take.plans[bar], role).length, `${role} at bar ${bar}`).toBeGreaterThan(0);
      }
    }
    // The fallback is the role's own v0.7 groove: with every role broken the take is the band before the musicians, note for note.
    // (Up to version 3: from version 4 the keys and guitar still share the comping slots whichever policy answered, and that is no fallback.)
    const everyone = live({ policies: allBreak, version: HARMONY_VERSION });
    const old = live({ version: null });
    expect(everyone.file.bars.map((b) => b.hash)).toEqual(old.file.bars.map((b) => b.hash));
    expect(everyone.lateNotes).toBe(0);
    for (const p of everyone.plans.filter((x) => x.kind === "play")) for (const f of Object.values(p.commit!.fallbacks ?? {})) expect(f).toBe("policy_failed");
  });

  it("a deadline missed by three ticks still reads the same cutoff, keeps every bar before it, and plays back exactly", async () => {
    const miss = stalled.commits.find((c) => c.bar === 20)!;
    expect(miss.late).toBeGreaterThanOrEqual(3 * TICK - 1e-9);
    for (const c of stalled.commits) if (c.bar > 0 && c.bar !== 20) expect(c.late, `bar ${c.bar}`).toBeLessThan(TICK + 1e-9);
    expect(miss.cutoff).toBe(miss.nominal);
    // Committed bars retain their hashes: everything the band had committed before the stall is the bar the unstalled band played.
    for (let i = 0; i < 20; i++) expect(stalled.file.bars[i].hash, `bar ${i}`).toBe(plain.file.bars[i].hash);
    expect((await replaySession(stalled.file)).mismatches).toEqual([]);
    expect((await replaySession(plain.file)).mismatches).toEqual([]);
    // The count is live: a stall longer than the lookahead does make a note late.
    expect(live({ stalls: [{ bar: 20, ticks: 6 }] }).lateNotes).toBeGreaterThan(0);
  });

  // ── a stale draft delivered late, a fallback prepared and discarded ──
  it("a stale draft delivered after its bar is ignored, and a prepared and discarded fallback leaves the next bar's voicing unchanged", () => {
    const control = run({ spec: SIX, player: riffFrom(FIRST_BAR), bars: 30, loop: true });
    const ensembleOf = (e: Engine) => (e as unknown as { ensemble: Ensemble }).ensemble;
    const memoryOf = (e: Engine) => JSON.stringify(ensembleOf(e).memory);
    const kept: Draft[] = [];
    const messy = run({
      spec: SIX, player: riffFrom(FIRST_BAR), bars: 30, loop: true,
      before: (e) => {
        const ens = ensembleOf(e);
        const draft = ens.draft.bind(ens);
        let calls = 0;
        // After each real draft: prepare the bar again with every role missing, and with a revised one, and drop both.
        const wrapped: Ensemble["draft"] = (ctx, input) => {
          const d = draft(ctx, input);
          const own = { ...ens.policies };
          const before = memoryOf(e);
          for (const r of SIX_ROLES_FOR_POLICIES()) ens.policies[r] = () => { throw new Error("late"); };
          const discarded = draft(ctx, input);
          for (const r of SIX_ROLES_FOR_POLICIES()) delete ens.policies[r];
          Object.assign(ens.policies, own);
          expect(memoryOf(e), `after discarding the fallback of bar ${ctx.bar}`).toBe(before);
          if (calls++ % 3 === 0) kept.push(discarded);
          return d;
        };
        ens.draft = wrapped;
      },
    });
    // Whatever was prepared on the side, nothing about the take moved: every bar, note for note, and every bar's plan.
    expect(messy.plans.map((p) => p.events)).toEqual(control.plans.map((p) => p.events));
    expect(messy.plans.map((p) => p.commit!.planHash)).toEqual(control.plans.map((p) => p.commit!.planHash));
    expect(memoryOf(messy.engine)).toBe(memoryOf(control.engine));
    // A draft nobody published, delivered after later bars have: refused, and it changes nothing.
    expect(kept.length).toBeGreaterThan(5);
    const ens = ensembleOf(messy.engine);
    const memory = memoryOf(messy.engine);
    for (const d of kept) expect(ens.commit(d, "late"), `bar ${d.plan.bar}`).toBeNull();
    expect(memoryOf(messy.engine)).toBe(memory);
    // The keys' voicing and the guitar's, which the next bar leads on from, are the ones the control left.
    expect(ens.memory.chords?.voicing?.length).toBeGreaterThan(0);
    expect(ens.memory.chords?.voicing).toEqual(ensembleOf(control.engine).memory.chords?.voicing);
    expect(ens.memory.guitar?.voicing).toEqual(ensembleOf(control.engine).memory.guitar?.voicing);
  });

  // ── an intentional rest is silence, not a fallback ──
  it("an intentional keys rest over a chord change stays silent: no fallback, no repeated bar, and the voicing it leaves is the one it had", () => {
    const SPLIT: ChartJSON = { version: "0.2", title: "Split", bpm: 100, time_sig: "4/4", key: "C major", genre: "jazz", phrase_bars: 4, sections: [{ name: "A", bars: 4, chords: ["Dm7 G7/B", "Cmaj7/E Am7", "Fmaj7 G7", "C"] }], form: ["A"] };
    const REST_BAR = 8;
    const resting: Policies = {
      ...COMPING_POLICIES,
      chords: (s, m) => {
        const own = COMPING_POLICIES.chords!(s, m);
        return own && s.bar === REST_BAR ? { ...own, action: "rest", alternative: undefined, reply: undefined } : own;
      },
    };
    const lineup: Part[] = ["drums", "bass", "chords", "guitar", "pad"];
    const voicings: (number[] | null | undefined)[] = [];
    const watch = (e: Engine) => {
      const ens = (e as unknown as { ensemble: Ensemble }).ensemble;
      const commit = ens.commit.bind(ens);
      ens.commit = (d, source) => {
        const out = commit(d, source);
        voicings[d.plan.bar] = ens.memory.chords?.voicing?.slice() ?? null;
        return out;
      };
    };
    const rested2 = run({ chart: SPLIT, lineup, loop: true, bars: 12, policies: resting, before: watch });
    const plan = rested2.plans[REST_BAR];
    expect(plan.slots!.length).toBe(2);
    expect(part(plan, "chords")).toEqual([]);
    expect(plan.layers).toContain("chords");
    expect(plan.repeated).toEqual([]);
    expect(plan.commit!.played.chords).toBe("rest");
    expect(plan.commit!.fallbacks?.chords).toBeUndefined();
    // The rest is the keys' alone: guitar and pad play both sides of the change, the bass lands the slash note.
    for (const role of ["guitar", "pad", "bass"] as Part[]) {
      expect(part(plan, role).some((e) => e.start < plan.slots![1].start), `${role} before`).toBe(true);
      expect(part(plan, role).some((e) => e.start >= plan.slots![1].start - 0.1), `${role} after`).toBe(true);
    }
    // The bars either side have keys, and the voicing after the rest is the one before it.
    expect(part(rested2.plans[REST_BAR - 1], "chords").length).toBeGreaterThan(0);
    expect(part(rested2.plans[REST_BAR + 1], "chords").length).toBeGreaterThan(0);
    expect(rested2.plans.length).toBe(12);
    expect(voicings[REST_BAR]).toEqual(voicings[REST_BAR - 1]);
    expect(voicings[REST_BAR - 1]!.length).toBeGreaterThan(0);
    // And a recording of it plays back as it was.
    return replaySession(rested2.file).then((r) => expect(r.mismatches).toEqual([]));
  });
});

// ───────────────────────────────────────────────────── 7 · compatibility ──

/** One long session that has everything the row names in it: a rest, a fallback, a stale answer, a Stage mute, a settings change and a cue. */
const SINK_POLICIES: Policies = {
  ...COMPING_POLICIES,
  chords: (s, m) => {
    const own = COMPING_POLICIES.chords!(s, m);
    if (!own) return own;
    if (s.bar === 7) return { ...own, action: "rest", alternative: undefined, reply: undefined };
    if (s.bar === 21) return { ...own, bar: s.bar - 1 };
    return own;
  },
  bass: (s, m) => {
    if (s.bar === 17) throw new Error("boom");
    return COMPING_POLICIES.bass!(s, m);
  },
  guitar: (s, m) => (s.bar === 25 ? null : COMPING_POLICIES.guitar!(s, m)),
};
/** The page's controls over the session, each landing the bar after the one prepared when it was pressed. */
const sinkControls = (e: Engine, _p: BarPlan, bar: number) => {
  if (bar === 5) e.setStage(["guitar"], []); //            Stage mute: lands on bar 6
  if (bar === 8) e.cue("build"); //                        a cue: bar 9
  if (bar === 10) e.setSubstitutions(true); //             a settings change: bar 11
  if (bar === 12) e.setMusicians(false); //                the musicians off: bars 13 and 14 are the v0.7 band's
  if (bar === 14) e.setMusicians(true, MUSICIANS_VERSION); // and back: bar 15 on
  if (bar === 18) e.setStage([], []); //                   unmute: bar 19
};
/** A song played to its end (or 120 bars) with the engine options given, returning its plans. */
const engineAndPlans = (spec: SongSpec, extra: object | undefined): BarPlan[] => playSongPlans(spec, extra);
/** The session, and the memory of every role as the live band held it after each bar. */
function sinkSession(version: number | null): Run & { memories: unknown[] } {
  const memories: unknown[] = [];
  const take = run({
    spec: SIX, version, loop: true, bars: 30, player: riffFrom(FIRST_BAR),
    after: (e, p, bar) => {
      memories[bar] = JSON.parse(JSON.stringify(e.roleMemory));
      sinkControls(e, p, bar);
    },
    ...(version === MUSICIANS_VERSION ? { policies: SINK_POLICIES } : {}),
  });
  return { ...take, memories };
}

describe("rehearsal 7 · compatibility", () => {
  it("pass-through matches the pre-change baseline for every song of the suite, and so does the band with the musicians off", () => {
    for (const spec of SONGS) {
      const off = barHashes(engineAndPlans(spec, undefined));
      const passed = barHashes(engineAndPlans(spec, { musicians: { version: PASS_THROUGH_VERSION } }));
      expect(off, `${spec.name}, musicians off`).toEqual(baseline[spec.name]);
      expect(passed, `${spec.name}, pass-through`).toEqual(baseline[spec.name]);
    }
  });

  for (const version of [null, PASS_THROUGH_VERSION, LISTENING_VERSION, HARMONY_VERSION, MUSICIANS_VERSION]) {
    it(`a session of ${version === null ? "the v0.7 band" : `policy version ${version}`}, with a Stage mute, a cue, a settings change and the musicians switched off and on, replays exactly${version === MUSICIANS_VERSION ? ", through a rest, a fallback and a stale answer" : ""}`, async () => {
      const take = sinkSession(version);
      expect(take.plans.length).toBe(30);
      const kinds = take.engine.controls.map((c) => c.kind);
      for (const kind of ["stage", "cue", "substitutions", "musicians"]) expect(kinds, kind).toContain(kind);
      const replay = await replaySession(take.file);
      expect(replay.mismatches).toEqual([]);
      expect(replay.plans.length).toBe(take.plans.length);
      // The musicians are off for bars 13 and 14 and on for the rest (or from bar 15, for the band that had them off).
      expect(replay.plans.map((p) => !!p.commit)).toEqual(take.plans.map((p) => !!p.commit));
      if (version === MUSICIANS_VERSION) {
        const played = (bar: number) => take.plans[bar].commit!;
        expect(played(7).played.chords).toBe("rest");
        expect(part(take.plans[7], "chords")).toEqual([]);
        expect(played(17).fallbacks).toEqual({ bass: "policy_failed" });
        expect(played(21).fallbacks).toEqual({ chords: "stale" });
        expect(played(25).fallbacks).toEqual({ guitar: "no_intention" });
        expect(take.plans[13].commit).toBeUndefined();
        expect(take.plans[14].commit).toBeUndefined();
        // And the replay has none of this build's policies to do it with: every bar is the recorded one, from its record.
        expect(replay.plans[7].commit!.played.chords).toBe("rest");
        expect(replay.plans[17].commit!.fallbacks).toEqual({ bass: "policy_failed" });
      }
      // Through a file and back: the same.
      expect((await replaySession(JSON.parse(JSON.stringify(take.file)))).mismatches).toEqual([]);
    });
  }

  it("a session from before the musicians (no policy version, no records) plays back, and so does one with its records cut out", async () => {
    const old = run({ spec: SIX, version: null, loop: true, bars: 30, player: riffFrom(FIRST_BAR), after: (e, _p, bar) => { if (bar === 5) e.setStage(["guitar"], []); if (bar === 8) e.cue("build"); if (bar === 18) e.setStage([], []); } }).file;
    expect("musicians" in old).toBe(false);
    expect(old.commits).toBeUndefined();
    expect((await replaySession(old)).mismatches).toEqual([]);
    // (A session whose band was made to rest or break by policies of its own needs its records to play those bars again; one of this build's own policies doesn't.)
    const own = run({ spec: SIX, loop: true, bars: 30, player: riffFrom(FIRST_BAR), after: sinkControls }).file;
    expect(own.commits).toBeDefined();
    const cut = (({ commits: _c, ...rest }) => rest)(own) as SessionFile;
    expect((await replaySession(cut)).mismatches).toEqual([]);
  });

  it("a seek into a recording leaves every role's memory where playing from bar 0 leaves it, and the bars after it are the recorded ones", () => {
    const take = sinkSession(MUSICIANS_VERSION);
    const planHashes = (plans: BarPlan[]) => plans.map((p) => p.commit?.planHash);
    const stored = (m: unknown) => JSON.parse(JSON.stringify(m));
    // The memory moves bar to bar, through the bars the musicians were off for (the v0.7 band's own state is what is handed back to them).
    expect(take.memories[13]).not.toEqual(take.memories[12]);
    for (const k of [1, 2, 5, 9, 12, 14, 16, 23, 29]) {
      const player = new SessionPlayer(take.file);
      player.fastForward(k);
      expect(stored(player.engine.roleMemory), `seek to ${k}`).toEqual(take.memories[k - 1]);
      const rest: BarPlan[] = [];
      for (let b = k; b < take.plans.length; b++) {
        rest.push(player.nextBar()!);
        player.feed((beat) => beat < (b + 1) * BPB);
      }
      expect(barHashes(rest), `seek to ${k}`).toEqual(barHashes(take.plans.slice(k)));
      expect(planHashes(rest), `seek to ${k}`).toEqual(planHashes(take.plans.slice(k)));
    }
    // The same from a file with no records: the band hears the player's notes up to the seek and arrives in the same place.
    const bare = (({ commits: _c, ...rest }) => rest)(take.file) as SessionFile;
    for (const k of [5, 16, 23]) {
      const player = new SessionPlayer(bare);
      player.fastForward(k);
      expect(stored(player.engine.roleMemory), `no records, seek to ${k}`).toEqual(take.memories[k - 1]);
    }
  });

  it("asking the roles in another order gives the same plans and the same notes", () => {
    const control = run({ spec: SIX, player: riffFrom(FIRST_BAR), bars: 30, loop: true });
    const reordered = (order: (a: Part[]) => Part[]) =>
      run({
        spec: SIX, player: riffFrom(FIRST_BAR), bars: 30, loop: true,
        before: (e) => {
          const ens = (e as unknown as { ensemble: Ensemble }).ensemble;
          const propose = ens.propose.bind(ens);
          ens.propose = (snap, opts = {}) => propose(snap, { ...opts, order: order([...snap.active]) });
        },
      });
    for (const order of [(a: Part[]) => [...a].reverse(), (a: Part[]) => [...a.slice(2), ...a.slice(0, 2)]]) {
      const got = reordered(order);
      expect(got.plans.map((p) => p.events)).toEqual(control.plans.map((p) => p.events));
      expect(got.plans.map((p) => p.commit!.planHash)).toEqual(control.plans.map((p) => p.commit!.planHash));
      expect(got.plans.map((p) => JSON.stringify(p.commit!.plan))).toEqual(control.plans.map((p) => JSON.stringify(p.commit!.plan)));
    }
    // The order is really changed: a policy that records who it was asked after sees them reversed.
    const asked: Part[][] = [];
    const spy = run({
      spec: SIX, player: riffFrom(FIRST_BAR), bars: 6, loop: true,
      policies: Object.fromEntries((["drums", "bass", "chords", "guitar", "pad", "percussion"] as Part[]).map((r) => [r, (s: { bar: number }, m: unknown) => { if (s.bar === 3) (asked[0] ??= []).push(r); return COMPING_POLICIES[r]!(s as never, m as never); }])) as Policies,
      before: (e) => {
        const ens = (e as unknown as { ensemble: Ensemble }).ensemble;
        const propose = ens.propose.bind(ens);
        ens.propose = (snap, opts = {}) => propose(snap, { ...opts, order: [...snap.active].reverse() });
      },
    });
    expect(spy.plans.length).toBe(6);
    expect(asked[0]).toEqual(["percussion", "pad", "guitar", "chords", "bass", "drums"]);
  });
});

// ───────────────────────────────────── the roadmap's "done when" line ──────

// "Parts, the conductor and Stage agree on every performed chord, and the recorded performance replays exactly through a deadline miss,
// a cue, a Stage mute or a seek." One performance: the jazz cadence on the page's scheduler, the player voicing D♭7 pass after pass, the
// band allowed to substitute; the bar that takes it up (13) has its commit tick missed; a build is cued, a Stage mute goes on and off,
// and the recording is sought into.

/** What a chord is made of for the comping parts: its tones, and the extensions the packs add. */
const playable = (symbol: string) => {
  const c = parseChord(symbol);
  const tones = c.intervals.map((i) => c.root + i);
  const minor = c.intervals.includes(3) && !c.intervals.includes(4);
  return new Set([...tones, c.root + 2, c.root + (minor ? 5 : 9)].map((n) => n % 12));
};

/** The player's notes of one bar, as the conductor is given them, read back from the recording (the live tracker forgets old bars). */
function playedBar(file: SessionFile, bar: number): PlayedNote[] {
  const start = bar * BPB;
  const open = new Map<number, { start: number; vel: number }>();
  const out: PlayedNote[] = [];
  for (const [beat, note, vel] of file.player) {
    if (vel > 0) open.set(note, { start: beat, vel });
    else {
      const on = open.get(note);
      if (!on) continue;
      open.delete(note);
      if (on.start >= start && on.start < start + BPB) out.push({ start: on.start - start, dur: beat - on.start, note, vel: on.vel });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

describe("done when: the parts, the conductor and Stage agree on every performed chord, and the performance replays exactly", () => {
  const lineup: Part[] = ["drums", "bass", "chords", "guitar", "pad"];
  const controls = (e: Engine, p: BarPlan) => {
    if (p.bar === 6) e.cue("build");
    if (p.bar === 10) e.setStage(["pad"], []);
    if (p.bar === 22) e.setStage([], []);
  };
  const take = live({ cadence: lineup, bars: 34, stalls: [{ bar: 13, ticks: 3 }], controls });
  const plans = take.plans;
  const substituted = plans.filter((p) => p.referenceSlots);

  it("is the performance it says it is: a missed deadline on the bar that substitutes, a cue, a mute, and no late note", () => {
    expect(plans.length).toBeGreaterThanOrEqual(33);
    expect(substituted.map((p) => p.bar).slice(0, 4)).toEqual([9, 13, 17, 21]);
    const miss = take.commits.find((c) => c.bar === 13)!;
    expect(miss.late).toBeGreaterThanOrEqual(3 * TICK - 1e-9);
    expect(miss.cutoff).toBe(miss.nominal);
    expect(take.lateNotes).toBe(0);
    expect(take.file.controls.filter((c) => c.kind === "cue" || c.kind === "stage").map((c) => [c.kind, c.at])).toEqual([["cue", 6], ["stage", 10], ["stage", 22]]);
    expect(plans.some((p) => p.moves.some((m) => m.label === "cue: build"))).toBe(true);
  });

  it("every pitched part plays the chord of its slot, on every bar of it", () => {
    for (const p of plans.filter((x) => x.kind === "play")) {
      for (const role of ["bass", "chords", "guitar", "pad"] as Part[]) {
        for (const slot of p.slots!) {
          // What starts inside the slot, except its last beat, where a hit may push the next chord early and the bass may approach it.
          const last = slot.start + slot.dur >= BPB;
          const tail = last ? 0.6 : 1.1;
          // (The walking bass passes through the key's other tones between its chord tones: it is on the chord on the slot's first beat.)
          const reach = role === "bass" ? slot.start + 0.5 : slot.start + slot.dur - tail;
          for (const e of part(p, role).filter((x) => x.start >= slot.start - 0.1 && x.start < reach)) {
            const slash = role === "bass" && parseChord(slot.chord).bass === e.note % 12;
            expect(playable(slot.chord).has(e.note % 12) || slash, `bar ${p.bar} ${role}: ${e.note % 12} at ${e.start.toFixed(2)} over ${slot.chord}`).toBe(true);
          }
        }
      }
    }
    // The premise: the bars that were taken up are really a different chord from the written one, in every part's notes.
    for (const p of substituted) {
      expect(p.slots!.map((s) => s.chord)).toEqual(["Db7"]);
      expect(p.chords).toEqual(["G7"]);
      expect(part(p, "bass").some((e) => e.note % 12 === 1)).toBe(true);
    }
  });

  it("the conductor, Stage, the fretboard and the recap read the same chord as the parts, in every bar", () => {
    const conductor = new Conductor(take.engine, null);
    const recap = buildRecap(take.file).bars;
    for (const [i, p] of plans.entries()) {
      conductor.barFinished(p, playedBar(take.file, p.bar));
      const slots = p.slots!;
      const next = plans[i + 1];
      for (const slot of slots) for (const beat of [slot.start, slot.start + slot.dur / 2, slot.start + slot.dur - 0.25]) {
        expect(stageChords(take.engine.chart, p, beat, next, undefined).current, `Stage, bar ${p.bar} beat ${beat}`).toBe(displayChord(slot.chord));
        expect(chordView(take.engine.chart, p, beat, next).chord?.symbol, `fretboard, bar ${p.bar} beat ${beat}`).toBe(slot.chord);
      }
      expect(shownChords(p).chords, `bar ${p.bar}`).toEqual(slots.map((s) => displayChord(s.chord)));
      expect(shownChords(p).written, `bar ${p.bar}`).toEqual(p.referenceSlots ? p.referenceSlots.map((s) => displayChord(s.chord)) : null);
      expect(recap[p.bar].chords, `recap, bar ${p.bar}`).toEqual(p.chords);
      expect(recap[p.bar].performed, `recap, bar ${p.bar}`).toEqual(p.referenceSlots ? slots.map((s) => s.chord) : undefined);
    }
    // And the conductor: in the bars the band performed D♭7 the player's D♭7 is inside, against the chord performed, and not against the written G7.
    for (const p of substituted.filter((x) => x.bar < 30)) {
      const c = new Conductor(new Engine(take.engine.chart, { genre: getGenre("jazz"), config: { loop: true } }), null);
      const bare = { ...p, slots: undefined, referenceSlots: undefined };
      c.barFinished(bare, playedBar(take.file, p.bar));
      expect(c.heard(bare).harmony.inside ?? 0, `bar ${p.bar} against the written chord`).toBeLessThan(1);
    }
    const sounding = new Conductor(take.engine, null);
    for (const [i, p] of plans.entries()) {
      sounding.barFinished(p, playedBar(take.file, p.bar));
      if (p.referenceSlots && i < 30) expect(sounding.heard(p).harmony.inside, `bar ${p.bar} against the performed chord`).toBe(1);
    }
  });

  it("replays exactly, with the deadline miss, the cue and the Stage mute in it", async () => {
    const replay = await replaySession(take.file);
    expect(replay.mismatches).toEqual([]);
    expect(replay.plans.length).toBe(plans.length);
    // The replayed band performs the same chords, and every reader agrees on them.
    for (const [i, p] of replay.plans.entries()) {
      expect(p.slots, `bar ${p.bar}`).toEqual(plans[i].slots);
      expect(p.referenceSlots, `bar ${p.bar}`).toEqual(plans[i].referenceSlots);
      expect(shownChords(p), `bar ${p.bar}`).toEqual(shownChords(plans[i]));
      expect(shownReason(p), `bar ${p.bar}`).toBe(shownReason(plans[i]));
    }
    // Played back from the player's notes alone, with the settings it was recorded under, the band is the same band.
    const again = await replaySession(take.file, { compare: {} });
    expect(again.differences).toEqual([]);
    expect(again.plans.map((p) => shownChords(p))).toEqual(plans.map((p) => shownChords(p)));
    // Through a file and back.
    expect((await replaySession(JSON.parse(JSON.stringify(take.file)))).mismatches).toEqual([]);
  });

  it("is the same performance whenever it is sought into: the memory, the chords the readers show and every bar after", () => {
    const hashes = (ps: BarPlan[]) => barHashes(ps);
    for (const k of [3, 8, 9, 12, 13, 14, 17, 21, 23, 30]) {
      const player = new SessionPlayer(take.file);
      player.fastForward(k);
      expect(JSON.parse(JSON.stringify(player.engine.roleMemory)), `seek to ${k}`).toEqual(JSON.parse(JSON.stringify(plans[k - 1].commit!.memory)));
      const rest: BarPlan[] = [];
      for (let b = k; b < plans.length; b++) {
        rest.push(player.nextBar()!);
        player.feed((beat) => beat < (b + 1) * BPB);
      }
      expect(hashes(rest), `seek to ${k}`).toEqual(hashes(plans.slice(k)));
      expect(rest.map((p) => shownChords(p)), `seek to ${k}`).toEqual(plans.slice(k).map((p) => shownChords(p)));
      expect(rest.map((p) => p.commit!.planHash), `seek to ${k}`).toEqual(plans.slice(k).map((p) => p.commit!.planHash));
    }
  });
});

// ───────────────────────────────── the spec's other claims, end to end ──

describe("the spec's other acceptance claims", () => {
  const trio = run({ spec: TRIO, player: riffFrom(FIRST_BAR), bars: 30 });

  it("shows one short reason for an audible shared decision, names the bar and the musicians in the recap, and announces no routine comping", () => {
    const recap = buildRecap(trio.file).bars;
    expect(caught(trio.plans).slice(0, 2)).toEqual([9, 13]);
    for (const p of trio.plans) {
      const catching = p.commit!.played.drums === "catch";
      expect(shownReason(p), `bar ${p.bar}`).toBe(catching ? "Keys left beat four to the drums" : null);
      expect(recap[p.bar].reason, `recap, bar ${p.bar}`).toBe(catching ? "Keys left beat four to the drums" : undefined);
      // The recap lists what was done to the bar: a role that kept its groove isn't named (the keys had nothing in the beat to leave, at some bars).
      const done = Object.entries(p.commit!.played).filter(([, a]) => a !== "keep");
      expect(recap[p.bar].roles, `recap, bar ${p.bar}`).toEqual(done.length ? Object.fromEntries(done) : undefined);
      if (catching) expect(recap[p.bar].roles, `recap, bar ${p.bar}`).toMatchObject({ drums: "catch" });
    }
  });

  it("allows at most one short foreground answer per phrase, over a long take of the six-piece", () => {
    const six = run({ spec: SIX, player: riffFrom(FIRST_BAR), bars: 64, loop: true });
    const perPhrase = new Map<number, number>();
    for (const p of six.plans) if (p.commit?.plan.reply) perPhrase.set(p.bar - (p.barInSection % 4), (perPhrase.get(p.bar - (p.barInSection % 4)) ?? 0) + 1);
    expect(perPhrase.size).toBeGreaterThan(8);
    for (const [phrase, n] of perPhrase) expect(n, `phrase from bar ${phrase}`).toBe(1);
  });

  it("an uncertain pitch still supplies a rhythmic accent: a riff of pitchless hits is caught on the same bars", () => {
    const hits: Player = (bar) => (bar >= FIRST_BAR ? RIFF[(bar - FIRST_BAR) % 2].map((at) => ({ at, note: UNPITCHED })) : null);
    const pitchless = run({ spec: TRIO, player: hits, bars: 30 });
    expect(caught(pitchless.plans).slice(0, 2)).toEqual([9, 13]);
    expect(inWindow(part(pitchless.plans[9], "chords"))).toEqual([]);
  });

  it("without the musicians a Stage mute is a mix change only: the band plays the same notes and nothing is recorded; with them, it is a recorded control", () => {
    const mute = (e: Engine, _p: BarPlan, bar: number) => {
      if (bar === 7) e.setStage(["drums"], []);
    };
    const off = run({ spec: TRIO, version: null, player: riffFrom(FIRST_BAR), bars: 20, after: mute });
    const plain = run({ spec: TRIO, version: null, player: riffFrom(FIRST_BAR), bars: 20 });
    expect(off.plans.map((p) => p.events)).toEqual(plain.plans.map((p) => p.events));
    expect(off.engine.controls.filter((c) => c.kind === "stage")).toEqual([]);
    const on = run({ spec: TRIO, player: riffFrom(FIRST_BAR), bars: 20, after: mute });
    expect(on.engine.controls.filter((c) => c.kind === "stage")).toEqual([{ at: 7, kind: "stage", muted: ["drums"], solo: [] }]);
    expect(on.file.controls.filter((c) => c.kind === "stage").length).toBe(1);
  });

  it("a Stage solo is the same: the roles left out are not heard, so they can't be answered or claim the beat", () => {
    const solo = run({ spec: TRIO, player: riffFrom(FIRST_BAR), bars: 20, after: (e, _p, bar) => { if (bar === 7) e.setStage([], ["chords"]); } });
    expect(caught(solo.plans)).toEqual([]);
    for (const p of solo.plans.filter((x) => x.bar >= 8)) {
      expect(p.commit!.plan.heard).toEqual(["chords"]);
      expect(p.commit!.plan.reply).toBeUndefined();
    }
    // Sound is post-engine: what the band plays is the take with no solo, bar for bar, from the bar the solo lands on.
    for (const p of solo.plans.filter((x) => x.bar >= 8)) expect(part(p, "drums").length).toBeGreaterThan(0);
  });

  it("a section stinger is the drummer's answer for its bar: nobody claims the beat against a fill, and the catch comes back on the next pass", () => {
    const fill = run({ spec: TRIO, player: riffFrom(FIRST_BAR), bars: 20, after: (e, _p, bar) => { if (bar === 8) e.submit([{ move: "fire_stinger", stinger: "fill", reason: "a fill" }], "leader"); } });
    expect(fill.plans[9].stingers).toContain("fill");
    expect(fill.plans[9].commit!.plan.reply).toBeUndefined();
    expect(fill.plans[9].commit!.played).toEqual({ drums: "keep", bass: "keep", chords: "keep" });
    expect(caught(fill.plans).slice(0, 1)).toEqual([13]);
  });

  it("a leader can't issue the player's end cue, while the player's own cue ends the song", () => {
    const asked: string[] = [];
    const leader: Leader = {
      decide: (ctx) => {
        asked.push(String(ctx.bar));
        return { moves: [{ move: "end_song", reason: "an expiring suggestion" }, { move: "set_intensity", value: 0.8, reason: "build" }], source: "llm" };
      },
    };
    let conductor: Conductor | undefined;
    const led = run({
      spec: TRIO, loop: true, bars: 24, player: riffFrom(FIRST_BAR),
      before: (e) => { conductor = new Conductor(e, leader, 1); },
      after: (_e, plan) => { conductor!.barFinished(plan, []); },
    });
    expect(asked.length).toBeGreaterThan(10);
    const moves = led.plans.flatMap((p) => p.moves);
    expect(moves.some((m) => m.move.move === "end_song")).toBe(false);
    expect(moves.some((m) => m.move.move === "set_intensity" && m.source === "llm")).toBe(true);
    expect(led.plans.some((p) => p.kind === "ending")).toBe(false);
    // The same song with the cue from the player ends.
    const cued = run({ spec: TRIO, loop: true, bars: 24, player: riffFrom(FIRST_BAR), after: (e, _p, bar) => { if (bar === 8) e.cue("end_song"); } });
    expect(cued.plans.some((p) => p.kind === "ending")).toBe(true);
  });

  it("the Follow Me band's chords are the follower's: Stage and the fretboard read the pivot on the bar the parts make it", () => {
    // D7 strums recurring through bar 11 pivot the band at bar 13 (bar 12 is already committed when the follower hears bar 11 end).
    const strum = (notes: number[]): PlayedNote[] => [0, 2].flatMap((beat) => notes.map((note, i) => ({ start: beat + i * 0.01, dur: 1.5, note, vel: 95 })));
    const A7 = [45, 52, 55, 61];
    const D7 = [50, 57, 60, 66];
    const engine = new Engine(loadChart(freeJamChart("funk", 112, "A7")), { seed: 9, genre: getGenre("funk"), config: { loop: true }, countIn: 0, band: defaultBand(LINEUP), musicians: { version: MUSICIANS_VERSION } });
    const tracker = new NoteTracker();
    engine.listenTo(tracker);
    const ctrl = new FollowMeController("funk", 112);
    const seed = ctrl.observeBar(strum(A7), BPB, -1, 1);
    engine.setLiveChord(seed.chord!, seed.nextChord, seed.key?.name ?? null);
    const plans: BarPlan[] = [engine.nextBar()!];
    for (let b = 0; b < 16; b++) {
      plans.push(engine.nextBar()!);
      const notes = b >= 10 && b <= 11 ? strum(D7) : strum(A7);
      for (const n of notes) {
        tracker.noteOn(b * BPB + n.start, n.note, 90);
        tracker.noteOff(b * BPB + n.start + n.dur, n.note);
      }
      const st = ctrl.observeBar(notes, BPB, b, engine.upcomingBar - b);
      if (st.chord) engine.setLiveChord(st.chord, st.nextChord, st.key?.name ?? null);
    }
    expect(plans.map((p) => p.chords[0]).indexOf("D7")).toBe(13);
    for (const bar of [11, 12, 13, 14]) {
      const p = plans[bar];
      const want = bar === 13 ? "D7" : "A7";
      expect(p.slots!.map((x) => x.chord), `bar ${bar}`).toEqual([want]);
      expect(stageChords(engine.chart, p, 1, plans[bar + 1], undefined).current, `Stage, bar ${bar}`).toBe(want);
      expect(chordView(engine.chart, p, 1, plans[bar + 1]).chord?.symbol, `fretboard, bar ${bar}`).toBe(want);
      // Every pitched role plays the chord Stage names.
      for (const role of ["bass", "chords"] as Part[]) expect(pcs(part(p, role)).size, `${role}, bar ${bar}`).toBeGreaterThan(0);
    }
    for (const role of ["chords"] as Part[]) expect([...pcs(part(plans[13], role))].every((pc) => [2, 6, 9, 0, 4, 11, 7].includes(pc)), "keys play D7's notes at the pivot bar").toBe(true);
  });
});

// ───────────────────────────── the hands-on gate's setup, pinned down ──

// The gate (a blind A/B on the funk trio) is by ear. What can be checked is that the two renders it compares are a fair pair: the same
// input, seed, drum catch and bass line, differing only in whether the keys play their ordinary pattern through beat four (A) or leave
// it open (B), and that there are seeds where the ordinary keys do play there, so that A and B can sound different at all.
//
// A can't be had by giving the keys a pass-through policy: the window a bar's plan reserves is left whatever the role's own action is
// (groove.ts: "what the plan reserved is left whatever the action", so that a fallback can't play into it). So A is B with the keys' part
// of the v0.7 groove, which is what the keys play when nobody reserves anything and which doesn't depend on the player.
describe("the hands-on gate's two renders (the A/B differ by the keys' beat four and nothing else)", () => {
  const seeds = Array.from({ length: 12 }, (_, i) => i + 1);
  const q = (evs: NoteEvent[]) => evs.map((e) => [e.note, sixteenth(e.start)]);
  const before = (evs: NoteEvent[]) => q(evs.filter((e) => e.start < 2.9));
  const take = (seed: number) => ({
    b: run({ spec: TRIO, seed, player: riffFrom(FIRST_BAR), bars: 30 }),
    ordinary: run({ spec: TRIO, seed, version: null, player: riffFrom(FIRST_BAR), bars: 30 }),
  });

  it("a keys policy that keeps its pattern still leaves the reserved beat open: A has to be rendered from the keys' own groove", () => {
    const keep: Policies = { ...LISTENING_POLICIES, chords: (s) => ({ role: "chords", bar: s.bar, revision: s.revision, action: "keep" }) };
    const kept = run({ spec: TRIO, seed: 1, version: LISTENING_VERSION, policies: keep, player: riffFrom(FIRST_BAR), bars: 30 });
    expect(caught(kept.plans).length).toBeGreaterThan(3);
    for (const bar of caught(kept.plans)) expect(inWindow(part(kept.plans[bar], "chords")), `bar ${bar}`).toEqual([]);
  });

  it("the keys differ from their ordinary groove only in beat four of the catch bars; the catch, the bass and the input are the same", () => {
    let catchBars = 0;
    let audible = 0;
    const seedsWithAudible: number[] = [];
    for (const seed of seeds) {
      const { b, ordinary } = take(seed);
      const bars = caught(b.plans);
      expect(bars.length, `seed ${seed}`).toBeGreaterThan(3);
      for (const p of b.plans) {
        const o = ordinary.plans[p.bar];
        const catching = bars.includes(p.bar);
        // Bass: the same line every bar, the catch bars included.
        expect(part(p, "bass").map((e) => e.note), `seed ${seed} bar ${p.bar} bass`).toEqual(part(o, "bass").map((e) => e.note));
        // Keys: the same bar, except for the open beat of a catch bar.
        if (!catching) expect(q(part(p, "chords")), `seed ${seed} bar ${p.bar} keys`).toEqual(q(part(o, "chords")));
        else {
          expect(before(part(p, "chords")), `seed ${seed} bar ${p.bar} keys before the window`).toEqual(before(part(o, "chords")));
          expect(inWindow(part(p, "chords")), `seed ${seed} bar ${p.bar} B's keys`).toEqual([]);
          catchBars++;
          if (inWindow(part(o, "chords")).length > 0) {
            audible++;
            if (!seedsWithAudible.includes(seed)) seedsWithAudible.push(seed);
          }
        }
        // Drums: the catch is the one thing the drummer adds; before the window the kit is the v0.7 kit.
        if (catching) expect(before(part(p, "drums")), `seed ${seed} bar ${p.bar} kit before the catch`).toEqual(before(part(o, "drums")));
        else expect(q(part(p, "drums")), `seed ${seed} bar ${p.bar} kit`).toEqual(q(part(o, "drums")));
      }
    }
    // The gate's setup step: "render the baseline first and confirm the keys audibly comp on beat four of the catch bar". For this lineup
    // and these seeds they do, at a good part of the catch bars, so A and B can be told apart by the opening and not by anything else.
    expect(catchBars).toBeGreaterThanOrEqual(seeds.length * 4);
    expect(audible, `seeds that qualify: ${seedsWithAudible.join(", ")}`).toBeGreaterThan(catchBars / 4);
    expect(seedsWithAudible.length).toBeGreaterThanOrEqual(3);
  });
});
