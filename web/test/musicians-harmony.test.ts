// v0.7.1, increment 3: harmony the band agrees on. Over a loop of Dm7 G7 Cmaj7
// Cmaj7 the player passes through an A flat, holds it, or voices Db7, and the
// band's chords are what the notes it plays and every reader sees. Assertions
// are on the performed slots, the notes the roles sound and what the conductor,
// fretboard and guitar prior read, not on what the policies said.
import { describe, expect, it } from "vitest";
import { defaultBand } from "../src/core/band";
import { loadChart, type ChartJSON } from "../src/core/chart";
import { Conductor } from "../src/core/conductor";
import { Engine, type BarContext, type BarPlan } from "../src/core/engine";
import { NoteTracker, type PlayedNote } from "../src/core/features";
import { FollowMeController, freeJamChart } from "../src/core/follow";
import { chordView } from "../src/core/fretboard";
import { loadGenre } from "../src/core/genre";
import { getGenre } from "../src/core/genres";
import { GrooveGenerator, realizeRole } from "../src/core/groove";
import { performedChords, performedContext, proposeHarmony, settleHarmony, type Resolving } from "../src/core/harmony";
import { HARMONY_VERSION, LISTENING_VERSION, PASS_THROUGH_VERSION, type HarmonyChoice, type RoleIntention, type SlotSpan, type Snapshot } from "../src/core/musicians";
import { replaySession, SessionRecorder } from "../src/core/session";
import { chordScale, displayChord, flat9Symbol, guideTones, isPlainDominant, parseChord, resolvesTo, stackVoicing, tritoneSymbol } from "../src/core/theory";
import type { NoteEvent, Part } from "../src/core/types";
import funkJson from "../../genres/funk.json";
import schemaJson from "../../schema/genre.schema.json";
import { playSong, SONGS } from "./musicians-songs";

/** A four-bar cadence in C, looped: the dominant is in the second bar of every pass. */
const CADENCE: ChartJSON = {
  version: "0.2",
  title: "Cadence",
  bpm: 120,
  time_sig: "4/4",
  key: "C major",
  genre: "jazz",
  phrase_bars: 4,
  band: { drums: "brushes", bass: "upright", chords: "piano" },
  sections: [{ name: "A", bars: 4, chords: ["Dm7", "G7", "Cmaj7", "Cmaj7"] }],
  form: ["A"],
};

const BPB = 4;
/** What the player plays in a bar: where, which note, how long. */
interface Played {
  at: number;
  note: number;
  dur: number;
}
type Player = (bar: number) => Played[];

const Ab = 68;
const G = 67;
const C = 60;
/** Db F Ab Cb, a hair apart. */
const DB7 = [61, 65, 68, 71];

/** The bar of a pass the dominant sounds in, and the tonic arrives in. */
const inDominant = (bar: number) => bar % 4 === 1;
const inTonic = (bar: number) => bar % 4 === 2;

/** A flat that passes in a short note and goes straight to the G, every pass. */
const passing: Player = (bar) => (inDominant(bar) ? [{ at: 0, note: Ab, dur: 0.4 }, { at: 0.5, note: G, dur: 1.5 }] : inTonic(bar) ? [{ at: 0, note: G, dur: 2 }] : []);
/** A flat held for two beats and led down to the G, every pass. */
const held: Player = (bar) => (inDominant(bar) ? [{ at: 0, note: Ab, dur: 2 }] : inTonic(bar) ? [{ at: 0, note: G, dur: 2 }] : []);
/** The A flat held on the first pass only. */
const heldOnce: Player = (bar) => (bar === 1 ? held(bar) : inTonic(bar) ? held(bar) : []);
/** The A flat held, but resolved to the E, not the G, on one pass. */
const heldAndTurned: Player = (bar) => (bar === 5 ? [{ at: 0, note: Ab, dur: 2 }] : held(bar)).map((n) => (bar === 6 ? { ...n, note: 64 } : n));
/** Db7 voiced, then the C, every pass. */
const voiced: Player = (bar) => (inDominant(bar) ? DB7.map((note, i) => ({ at: i * 0.01, note, dur: 2 })) : inTonic(bar) ? [{ at: 0, note: C, dur: 2 }] : []);
const quiet: Player = () => [];

interface Jam {
  engine: Engine;
  plans: BarPlan[];
  tracker: NoteTracker;
  chart: ReturnType<typeof loadChart>;
}

/** The cadence played to a pretend player, the way the page and the eval feed it: each bar's notes go in as soon as the bar is prepared. */
function jam(player: Player, opts: { bars?: number; version?: number; allow?: boolean; raw?: ChartJSON; genre?: string; seed?: number; band?: Part[]; steps?: (engine: Engine, bar: number) => void } = {}): Jam {
  const raw = opts.raw ?? CADENCE;
  const chart = loadChart(raw);
  const engine = new Engine(chart, {
    seed: opts.seed ?? 5,
    genre: getGenre(opts.genre ?? raw.genre ?? "jazz"),
    config: { loop: true },
    countIn: 0,
    ...(opts.band ? { band: defaultBand(opts.band) } : {}),
    musicians: { version: opts.version ?? HARMONY_VERSION },
  });
  if (opts.allow) engine.setSubstitutions(true);
  const tracker = new NoteTracker();
  engine.listenTo(tracker);
  const plans: BarPlan[] = [];
  for (let b = 0; b < (opts.bars ?? 16); b++) {
    const plan = engine.nextBar();
    if (!plan) break;
    plans.push(plan);
    for (const n of player(plan.bar)) {
      tracker.noteOn(plan.bar * BPB + n.at, n.note, 90);
      tracker.noteOff(plan.bar * BPB + n.at + n.dur, n.note);
    }
    opts.steps?.(engine, b);
  }
  return { engine, plans, tracker, chart };
}

const symbols = (p: BarPlan) => (p.slots ?? []).map((s) => s.chord);
const part = (p: BarPlan, role: Part): NoteEvent[] => p.events.filter((e) => e.part === role);
const pcs = (events: NoteEvent[]) => new Set(events.map((e) => e.note % 12));
/** Notes that begin before beat `to` of the bar, leaving the anticipation of the next chord out. */
const before = (events: NoteEvent[], to: number) => events.filter((e) => e.start < to);
const FIRST = 9; // the first bar a cadence can be taken up: the passes at bars 1 and 5 have been heard

describe("the cadence, three ways", () => {
  it("keeps G7 when the A flat only passes through", () => {
    const { plans } = jam(passing, { allow: true });
    for (const p of plans) expect(p.slots!.every((s, i) => s.chord === p.chords[i])).toBe(true);
    expect(plans.some((p) => p.referenceSlots)).toBe(false);
    expect(plans.some((p) => p.commit?.plan.reason)).toBe(false);
  });

  it("colours G7 as G7b9 when the A flat is held, pass after pass, and leads to the G", () => {
    const { plans } = jam(held, { allow: true });
    expect(plans.filter((p) => symbols(p).includes("G7b9")).map((p) => p.bar)).toEqual([9, 13]);
    const p = plans[FIRST];
    expect(symbols(p)).toEqual(["G7b9"]);
    expect(p.referenceSlots!.map((s) => s.chord)).toEqual(["G7"]);
    expect(p.chords).toEqual(["G7"]);
    expect(p.commit!.plan.reason).toBe("Band coloured G7 as G7♭9");
    expect(p.commit!.plan.harmony).toEqual([{ slot: 0, kind: "colour", evidence: expect.any(Array) }]);
  });

  it("takes Db7 for everyone when the player voices it, pass after pass, and substitutions are on", () => {
    const { plans } = jam(voiced, { allow: true });
    expect(plans.filter((p) => symbols(p).includes("Db7")).map((p) => p.bar)).toEqual([9, 13]);
    expect(plans[FIRST].referenceSlots!.map((s) => s.chord)).toEqual(["G7"]);
    expect(plans[FIRST].commit!.plan.reason).toBe("Band took G7 as D♭7");
  });

  it("is three distinct outcomes over the same cadence", () => {
    const outcome = (player: Player) => symbols(jam(player, { allow: true }).plans[FIRST]);
    expect([outcome(passing), outcome(held), outcome(voiced)]).toEqual([["G7"], ["G7b9"], ["Db7"]]);
  });

  it("waits for the second pass, and for the passes to agree", () => {
    // Heard once: nothing yet. Heard twice but turned to another note the second time: the written chord.
    expect(symbols(jam(heldOnce, { allow: true }).plans[FIRST])).toEqual(["G7"]);
    expect(symbols(jam(heldAndTurned, { allow: true }).plans[FIRST])).toEqual(["G7"]);
    expect(jam(held, { allow: true }).plans.slice(0, FIRST).some((p) => p.referenceSlots)).toBe(false);
  });

  it("goes back to the written chord when the player stops", () => {
    const stops: Player = (bar) => (bar < 11 ? held(bar) : []);
    const got = jam(stops, { allow: true, bars: 20 }).plans;
    expect(got.filter((p) => symbols(p).includes("G7b9")).map((p) => p.bar)).toEqual([9, 13]);
    expect(symbols(got[17])).toEqual(["G7"]);
  });
});

describe("the notes of the three outcomes", () => {
  const colour = jam(held, { allow: true });
  const written = jam(quiet, { allow: true });

  it("keeps the bass on G and off the A natural over G7b9", () => {
    for (const bar of [9, 13]) {
      const bass = part(colour.plans[bar], "bass");
      expect(bass.length).toBeGreaterThan(0);
      expect(pcs(bass).has(9)).toBe(false);
      expect([...bass].sort((a, b) => a.start - b.start)[0].note % 12).toBe(7);
    }
  });

  it("voices the A flat above the third and seventh, then leads it down to the G over Cmaj7", () => {
    const p = colour.plans[FIRST];
    const keys = before(part(p, "chords"), 3);
    expect(keys.length).toBeGreaterThan(0);
    expect(pcs(keys)).toEqual(new Set([11, 5, 8]));
    const top = (events: NoteEvent[]) => Math.max(...events.map((e) => e.note));
    const above = (events: NoteEvent[], pc: number) => events.filter((e) => e.note % 12 === pc).every((e) => e.note > Math.min(...events.filter((x) => x.note % 12 === 11).map((x) => x.note)));
    expect(above(keys, 8)).toBe(true);
    expect(top(keys) % 12).toBe(8);
    // The tonic's first chord carries the same voice a semitone down, on the 5th.
    const next = part(colour.plans[FIRST + 1], "chords").filter((e) => e.start < 0.5);
    expect(next.length).toBeGreaterThan(0);
    expect(Math.max(...next.map((e) => e.note))).toBe(top(keys) - 1);
    expect(Math.max(...next.map((e) => e.note)) % 12).toBe(7);
  });

  it("leaves a bar of the written G7 as it was", () => {
    // The same bar, with nothing played: G7 is what the roles are given.
    expect(symbols(written.plans[FIRST])).toEqual(["G7"]);
    expect(part(written.plans[FIRST], "bass").length).toBeGreaterThan(0);
  });
});

describe("a b9 has no natural 9 to its scale", () => {
  const slot = (symbol: string) => ({ start: 0, dur: BPB, chord: parseChord(symbol) });
  const ctxFor = (seed: number, symbol: string, harmony: boolean): BarContext => {
    const genre = getGenre("jazz");
    return {
      bar: 3, kind: "play", section: "A", barInSection: 3, sectionBars: 8, barInPhrase: 3, phraseBars: 4, lastBarOfSection: false, level: 2, feel: "normal",
      parts: ["bass"], band: defaultBand(["bass"]), slots: [slot(symbol)], next: parseChord("Cmaj7"), bpb: BPB, genre, seed, stingers: [], cymbal: "ride", ending: null, firstChord: parseChord("Cmaj7"),
      ...(harmony ? { harmony: true } : {}),
    };
  };
  const bassPcs = (symbol: string, harmony: boolean) => {
    const seen = new Set<number>();
    for (let seed = 1; seed <= 60; seed++) for (let bar = 0; bar < 6; bar++) {
      const gen = new GrooveGenerator();
      const ctx = { ...ctxFor(seed, symbol, harmony), bar };
      for (const e of gen.generate(ctx).bass ?? []) if (e.start < BPB - 0.5) seen.add(e.note % 12);
    }
    return seen;
  };

  it("keeps the walking bass off the A natural over G7b9, and still plays it over the older plain G7 (the band before version 3)", () => {
    expect(bassPcs("G7b9", true).has(9)).toBe(false);
    expect(bassPcs("G7b9", false).has(9)).toBe(true);
    // The tones the band does play are G7's, and the b9.
    for (const pc of bassPcs("G7b9", true)) expect([7, 8, 10, 11, 1, 2, 4, 5, 3].includes(pc)).toBe(true);
  });

  it("plays a plain G7 the same with or without the performed harmony", () => {
    expect([...bassPcs("G7", true)].sort()).toEqual([...bassPcs("G7", false)].sort());
  });
});

describe("a muted comper isn't named in the reason", () => {
  const band: Part[] = ["drums", "bass", "chords", "guitar"];
  const withMute = (muted: Part[]) => jam(voiced, { allow: false, band, steps: (e, b) => { if (b === 0) e.setStage(muted, []); } });

  it("names the keys and the guitar when both are heard, and the keys alone with the guitar muted on Stage", () => {
    const heard = withMute([]);
    expect(heard.plans[FIRST].commit!.plan.reason).toBe("Keys and guitar kept to the guide tones of G7");
    const muted = withMute(["guitar"]);
    expect(muted.plans[FIRST].commit!.plan.heard).toEqual(["drums", "bass", "chords"]);
    expect(muted.plans[FIRST].commit!.plan.reason).toBe("Keys kept to the guide tones of G7");
    // What the band plays is the same: the mute is post-engine.
    expect(muted.plans[FIRST].events).toEqual(heard.plans[FIRST].events);
    expect(muted.plans[FIRST].slots).toEqual(heard.plans[FIRST].slots);
  });
});

describe("with substitutions off", () => {
  const off = jam(voiced, { allow: false });
  const on = jam(voiced, { allow: true });

  it("keeps G7 in the plan and says so", () => {
    expect(symbols(off.plans[FIRST])).toEqual(["G7"]);
    expect(off.plans[FIRST].referenceSlots).toBeUndefined();
    expect(off.plans[FIRST].slots![0].voicing).toBe("guide");
    expect(off.plans[FIRST].commit!.plan.reason).toBe("Keys kept to the guide tones of G7");
  });

  it("has the compers play only B and F against the D flat 7, and the written bass on G", () => {
    for (const bar of [9, 13]) {
      const keys = before(part(off.plans[bar], "chords"), 3);
      expect(keys.length).toBeGreaterThan(0);
      expect(pcs(keys)).toEqual(new Set([11, 5]));
      const bass = part(off.plans[bar], "bass").sort((a, b) => a.start - b.start);
      expect(bass[0].note % 12).toBe(7);
      // Not the 9th (A) or the 13th (E), which would sound against the player's A flat and C flat.
      expect(pcs(before(part(off.plans[bar], "chords"), 3)).has(9)).toBe(false);
      expect(pcs(before(part(off.plans[bar], "chords"), 3)).has(4)).toBe(false);
    }
  });

  it("changes the bass root, with the same slot for the compers, when they are on", () => {
    const bass = part(on.plans[FIRST], "bass").sort((a, b) => a.start - b.start);
    expect(bass[0].note % 12).toBe(1);
    // Db7's third, seventh, 9th and 13th (the shell voicing leaves the root to the bass), and none of G7's.
    expect(pcs(before(part(on.plans[FIRST], "chords"), 3))).toEqual(new Set([5, 11, 3, 10]));
    expect(symbols(on.plans[FIRST])).toEqual(["Db7"]);
  });

  it("is a recorded control, and lands on the next eligible bar", () => {
    const e = jam(voiced, { allow: false, bars: 11, steps: (engine, b) => void (b === 10 && engine.setSubstitutions(true)) });
    expect(e.engine.controls.filter((c) => c.kind === "substitutions")).toEqual([{ at: 10, kind: "substitutions", on: true }]);
    // Switched on after bar 10 was prepared: bar 11 is the first the band can take Db7 in... but the cadence is in bars 13, 17.
    const later = jam(voiced, { allow: false, bars: 18, steps: (engine, b) => void (b === 10 && engine.setSubstitutions(true)) });
    expect(symbols(later.plans[9])).toEqual(["G7"]);
    expect(symbols(later.plans[13])).toEqual(["Db7"]);
    expect(symbols(later.plans[17])).toEqual(["Db7"]);
  });

  it("is off to start with, and only a genre that permits it can take it", () => {
    expect(new Engine(loadChart(CADENCE), { genre: getGenre("jazz") }).allowsSubstitutions).toBe(false);
    // The same jam in funk: the pack lists no substitutions, so the band keeps the written roots even with the setting on.
    const funk = jam(voiced, { allow: true, genre: "funk", raw: { ...CADENCE, genre: "funk", band: undefined } as ChartJSON });
    expect(funk.plans.some((p) => symbols(p).includes("Db7"))).toBe(false);
  });
});

describe("every reader hears the band's chords", () => {
  const sub = jam(voiced, { allow: true });
  const plan = sub.plans[FIRST];
  const played: PlayedNote[] = DB7.map((note, i) => ({ start: i * 0.01, dur: 2, note, vel: 90 }));

  it("scores Db7 inside when the band played Db7, and outside the chart's G7 when it did not", () => {
    const harmonyOf = (p: BarPlan) => {
      const conductor = new Conductor(new Engine(sub.chart, { genre: getGenre("jazz"), config: { loop: true } }), null);
      conductor.barFinished(p, played);
      return conductor.heard(p).harmony;
    };
    const performed = harmonyOf(plan);
    const written = harmonyOf({ ...plan, slots: undefined, referenceSlots: undefined });
    expect(performed.inside).toBe(1);
    expect(written.inside!).toBeLessThan(1);
    expect(written.outside! + written.colour!).toBeGreaterThan(0);
  });

  it("shows Db7 on the fretboard, and gives the guitar listener Db7 as its chord prior, in the bar and the beat before the next", () => {
    expect(chordView(sub.chart, plan, 1, sub.plans[FIRST + 1]).chord?.symbol).toBe("Db7");
    expect(chordView(sub.chart, plan, 3.5, sub.plans[FIRST + 1])).toMatchObject({ chord: { symbol: "Db7" }, next: { symbol: "Cmaj7" } });
    expect(chordView(sub.chart, { ...plan, slots: undefined }, 1).chord?.symbol).toBe("G7");
    // The bar before the cadence looks ahead to what the next bar is performed as.
    expect(chordView(sub.chart, sub.plans[FIRST - 1], 3.5, plan).next?.symbol).toBe("Db7");
  });

  it("reads plans without slots exactly as before", () => {
    const old = jam(held, { version: LISTENING_VERSION, bars: 12 });
    for (const p of old.plans) {
      expect(p.slots).toBeUndefined();
      expect(chordView(old.chart, p, 0.5).chord?.symbol).toBe(old.chart.sections.get(p.section)!.barChords(p.barInSection)[0].chord.symbol);
    }
    expect(jam(held, { version: PASS_THROUGH_VERSION, bars: 12 }).plans.some((p) => p.slots)).toBe(false);
  });
});

describe("a bar with two chords", () => {
  // Every bar splits the chord at beat 2; the second bar's first chord has an explicit slash bass, and so has the first bar's second.
  const SPLIT = (genre: string): ChartJSON => ({
    version: "0.2", title: "Split", bpm: 100, time_sig: "4/4", key: "C major", genre, phrase_bars: 4,
    sections: [{ name: "A", bars: 4, chords: ["Dm7 G7/B", "Cmaj7/E Am7", "Fmaj7 G7", "C"] }],
    form: ["A"],
  });
  const PITCHED: Part[] = ["bass", "chords", "guitar", "pad"];
  const LINEUP: Part[] = ["drums", ...PITCHED];

  /** What a chord is made of for the comping parts: its tones, and the extensions the packs add. */
  const allowed = (symbol: string) => {
    const c = parseChord(symbol);
    const tones = c.intervals.map((i) => c.root + i);
    const minor = c.intervals.includes(3) && !c.intervals.includes(4);
    return new Set([...tones, c.root + 2, c.root + (minor ? 5 : 9)].map((n) => n % 12));
  };

  for (const genre of ["jazz", "funk"]) {
    const got = jam(quiet, { raw: SPLIT(genre), band: LINEUP, bars: 4, genre });

    it(`has every pitched role play the chord of the slot it is in, on both sides of the boundary (${genre})`, () => {
      for (const p of got.plans) {
        expect(p.slots!.length === p.chords.length).toBe(true);
        for (const role of PITCHED) {
          const events = part(p, role);
          expect(events.length).toBeGreaterThan(0);
          for (const slot of p.slots!) {
            // What starts in the slot, except its last beat (the last half beat at the end of the bar), where a hit may push
            // the next chord early and the bass may approach it.
            const inside = events.filter((e) => e.start >= slot.start - 0.1 && e.start < slot.start + slot.dur - (slot.start + slot.dur < BPB ? 1.1 : 0.6));
            const ok = allowed(slot.chord);
            // Anything that sounds in the slot is the slot's, not the other chord's.
            for (const e of inside) if (!ok.has(e.note % 12) && !(role === "bass" && parseChord(slot.chord).bass === e.note % 12)) throw new Error(`${genre} bar ${p.bar} ${role}: note ${e.note % 12} at ${e.start.toFixed(2)} is not in ${slot.chord}`);
          }
        }
      }
    });

    it(`has the bass on the slash note of its slot (${genre})`, () => {
      const first = (p: BarPlan, from: number, to: number) => part(p, "bass").filter((e) => e.start >= from - 0.1 && e.start < to).sort((a, b) => a.start - b.start)[0];
      // G7/B from beat 2 of the first bar, Cmaj7/E from the start of the second.
      expect(first(got.plans[0], 2, 4).note % 12).toBe(11);
      expect(first(got.plans[1], 0, 2).note % 12).toBe(4);
      expect(first(got.plans[1], 2, 4).note % 12).toBe(9);
      expect(first(got.plans[2], 2, 4).note % 12).toBe(7);
    });

    it(`has nothing of the first chord sound on into the second (${genre})`, () => {
      for (const p of got.plans) {
        const boundary = p.slots!.length > 1 ? p.slots![1].start : null;
        if (boundary === null) continue;
        for (const role of ["chords", "guitar", "pad"] as Part[]) {
          // A hit that began before the boundary is over by it, to a hair of the humanising.
          for (const e of part(p, role)) if (e.start < boundary - 0.1) expect(e.start + e.dur).toBeLessThanOrEqual(boundary + 0.15);
        }
      }
    });
  }
});

describe("following the player", () => {
  // The way the page wires Follow Me: when bar b ends the follower hears it, and what it decides first sounds two bars on.
  const strum = (notes: number[]): PlayedNote[] => [0, 2].flatMap((beat) => notes.map((note, i) => ({ start: beat + i * 0.01, dur: 1.5, note, vel: 95 })));
  const single = (note: number): PlayedNote[] => [0, 2].map((beat) => ({ start: beat, dur: 0.85, note, vel: 92 }));
  const A7 = [45, 52, 55, 61];
  const D7 = [50, 57, 60, 66];
  const PITCHED: Part[] = ["bass", "chords", "guitar", "pad"];
  const LINEUP: Part[] = ["drums", ...PITCHED];
  /** The pitch classes of a chord symbol's tones. */
  const toneSet = (symbol: string) => {
    const c = parseChord(symbol);
    return new Set(c.intervals.map((i) => (c.root + i) % 12));
  };

  function follow(played: (bar: number) => PlayedNote[], opts: { bars?: number; version?: number; lockAt?: number } = {}) {
    const genre = getGenre("funk");
    const engine = new Engine(loadChart(freeJamChart("funk", 112, "A7")), {
      seed: 9,
      genre,
      config: { loop: true },
      countIn: 0,
      band: defaultBand(LINEUP),
      musicians: { version: opts.version ?? HARMONY_VERSION },
    });
    const tracker = new NoteTracker();
    engine.listenTo(tracker);
    const ctrl = new FollowMeController("funk", 112);
    const seed = ctrl.observeBar(strum(A7), BPB, -1, 1);
    engine.setLiveChord(seed.chord!, seed.nextChord, seed.key?.name ?? null);
    const plans: BarPlan[] = [engine.nextBar()!];
    const live: string[] = [seed.chord!];
    for (let b = 0; b < (opts.bars ?? 18); b++) {
      plans.push(engine.nextBar()!);
      if (b === opts.lockAt) ctrl.setLocked(true);
      const notes = played(b);
      for (const n of notes) {
        tracker.noteOn(b * BPB + n.start, n.note, 90);
        tracker.noteOff(b * BPB + n.start + n.dur, n.note);
      }
      const st = ctrl.observeBar(notes, BPB, b, engine.upcomingBar - b);
      if (st.chord) engine.setLiveChord(st.chord, st.nextChord, st.key?.name ?? null);
      live.push(st.chord ?? live[live.length - 1]);
    }
    return { plans, live, engine };
  }

  /** D7 strummed over a vamp on A7 in bars `from` to `through`. */
  const turnsTo = (from: number, through: number) => (bar: number) => (bar >= from && bar <= through ? strum(D7) : strum(A7));

  it("has the band's chords be the ones the follower accepted, nothing else", () => {
    const { plans, live } = follow(turnsTo(10, 11));
    // What the follower decided when bar k ended first sounds in bar k+2.
    for (const p of plans) {
      expect(p.slots!.map((s) => s.chord)).toEqual(p.chords);
      expect(p.referenceSlots).toBeUndefined();
      expect(p.commit?.plan.reason).toBeUndefined();
    }
    for (let k = 0; k + 2 < plans.length; k++) expect(plans[k + 2].chords[0]).toBe(live[k + 1]);
  });

  for (const through of [7, 11]) {
    it(`has every pitched role pivot to D7 together in bar ${through + 2}, two bars after the D7 strums recurred through bar ${through}`, () => {
      const { plans } = follow(turnsTo(through - 1, through), { bars: through + 6 });
      const sounds = plans.map((p) => p.chords[0]);
      expect(sounds.indexOf("D7")).toBe(through + 2);
      expect(sounds.slice(0, through + 2).every((c) => c === "A7")).toBe(true);
      for (const role of PITCHED) {
        const before = part(plans[through + 1], role);
        const at = part(plans[through + 2], role);
        expect(before.length).toBeGreaterThan(0);
        expect(at.length).toBeGreaterThan(0);
        // A7 up to the bar, D7 from it: its tones and nothing of the other chord's third.
        for (const e of before.filter((e) => e.start < 3)) expect(toneSet("A7").has(e.note % 12) || [2, 11].includes(e.note % 12)).toBe(true);
        for (const e of at.filter((e) => e.start < 3)) expect(toneSet("D7").has(e.note % 12) || [4, 11].includes(e.note % 12)).toBe(true);
      }
      // The bass is on D the moment the chord is, the keys' third is F sharp.
      expect(Math.min(...part(plans[through + 2], "bass").filter((e) => e.start < 0.5).map((e) => e.note)) % 12).toBe(2);
      expect(pcs(before(part(plans[through + 2], "chords"), 3)).has(6)).toBe(true);
    });
  }

  it("moves the same bar at policy versions 1, 2 and 3", () => {
    const chordsOf = (version: number) => follow(turnsTo(10, 11), { version }).plans.map((p) => p.chords[0]);
    expect(chordsOf(PASS_THROUGH_VERSION)).toEqual(chordsOf(HARMONY_VERSION));
    expect(chordsOf(LISTENING_VERSION)).toEqual(chordsOf(HARMONY_VERSION));
  });

  it("keeps the locked loop, whatever the player strums", () => {
    const { plans } = follow(turnsTo(8, 13), { lockAt: 4 });
    expect(plans.every((p) => p.chords[0] === "A7")).toBe(true);
    expect(plans.every((p) => p.slots!.map((s) => s.chord).join() === "A7")).toBe(true);
    for (const p of plans.slice(8)) expect(part(p, "bass").filter((e) => e.start < 0.5).every((e) => e.note % 12 === 9)).toBe(true);
  });

  it("keeps A7, and the bass on A, when a single E goes by", () => {
    const { plans } = follow((bar) => (bar === 10 ? single(64) : strum(A7)));
    expect(plans.every((p) => p.chords.join() === "A7" && p.slots!.map((s) => s.chord).join() === "A7")).toBe(true);
    for (const p of plans.slice(10)) expect(Math.min(...part(p, "bass").filter((e) => e.start < 0.5).map((e) => e.note)) % 12).toBe(9);
  });
});

describe("the theory the harmony stands on", () => {
  const c = parseChord;

  it("plays a dominant's b9 on its scale only where the band can play it: half-whole in jazz, mixolydian b9 elsewhere, the old scale with no genre", () => {
    expect(chordScale(c("G7b9"), "jazz")).toEqual([0, 1, 3, 4, 6, 7, 9, 10]);
    expect(chordScale(c("G7b9"), "funk")).toEqual([0, 1, 4, 5, 7, 9, 10]);
    expect(chordScale(c("G7b9"), "blues-rock")).toEqual([0, 1, 4, 5, 7, 9, 10]);
    // Without a genre it is the mixolydian every band before the performed harmony played, a natural 9 in it.
    expect(chordScale(c("G7b9"))).toEqual([0, 2, 4, 5, 7, 9, 10]);
    // No scale has the natural 9 of G7b9 (A) in it, and none of the others change.
    for (const g of ["jazz", "funk", "blues-rock"]) expect(chordScale(c("G7b9"), g).includes(2)).toBe(false);
    for (const symbol of ["G7", "G9", "Dm7", "Cmaj7", "F#m7b5", "Db7"]) for (const g of ["jazz", "funk"]) expect(chordScale(c(symbol), g)).toEqual(chordScale(c(symbol)));
  });

  it("finds the third and seventh a chord is known by, and shares them with the dominant a tritone away", () => {
    const sorted = (symbol: string) => [...guideTones(c(symbol))].sort((a, b) => a - b);
    expect(sorted("G7")).toEqual([5, 11]);
    expect(sorted("Db7")).toEqual([5, 11]);
    expect(sorted("G7b9")).toEqual([5, 11]);
    expect(sorted("Dm7")).toEqual([0, 5]);
    expect(sorted("Cmaj7")).toEqual([4, 11]);
    // A plain major chord's sixth stands for its seventh, a plain minor chord's b7 does.
    expect(sorted("C")).toEqual([4, 9]);
    expect(sorted("Am")).toEqual([0, 7]);
  });

  it("knows a plain dominant, and not one with a b9, a suspension, a slash bass or a different quality", () => {
    for (const yes of ["G7", "G9", "G13", "Db7"]) expect(isPlainDominant(c(yes))).toBe(true);
    for (const no of ["G7b9", "G7#9", "G7sus4", "G7/B", "Gm7", "Gmaj7", "G", "Dm7"]) expect(isPlainDominant(c(no))).toBe(false);
  });

  it("knows what a dominant resolves to: a major chord a fourth up", () => {
    expect(resolvesTo(c("G7"), c("C"))).toBe(true);
    expect(resolvesTo(c("G7"), c("Cmaj7"))).toBe(true);
    for (const no of ["Cm7", "C7", "F", "Gmaj7", "Csus4"]) expect(resolvesTo(c("G7"), c(no))).toBe(false);
  });

  it("names the colour and the substitute", () => {
    expect(flat9Symbol(c("G7"))).toBe("G7b9");
    expect(flat9Symbol(c("Bb9"))).toBe("Bb7b9");
    expect(tritoneSymbol(c("G7"))).toBe("Db7");
    expect(tritoneSymbol(c("Db7"))).toBe("G7");
    // The data stays ASCII and parses back.
    expect(c(flat9Symbol(c("G7"))).intervals).toContain(13);
    expect(c(tritoneSymbol(c("G7"))).root).toBe(1);
  });

  it("shows b and # as flat and sharp signs, in the root, the quality and the slash bass, and changes nothing else", () => {
    expect(displayChord("G7b9")).toBe("G7♭9");
    expect(displayChord("Db7")).toBe("D♭7");
    expect(displayChord("C#7#9")).toBe("C♯7♯9");
    expect(displayChord("Ebmaj7/Bb")).toBe("E♭maj7/B♭");
    expect(displayChord("F#m7b5")).toBe("F♯m7♭5");
    for (const plain of ["G7", "Cmaj7", "Dm7", "B", "Bm"]) expect(displayChord(plain)).toBe(plain);
  });

  it("stacks a voicing's pitch classes bottom up, near the last voicing, or says it doesn't fit", () => {
    const voicing = stackVoicing([4, 10, 1, 6], null, 48, 72, 60)!;
    expect(voicing.map((n) => n % 12)).toEqual([4, 10, 1, 6]);
    expect([...voicing].sort((a, b) => a - b)).toEqual(voicing);
    expect(voicing.every((n) => n >= 48 && n <= 72)).toBe(true);
    // Led from the last voicing: not further than it has to go.
    expect(stackVoicing([4, 10, 1, 6], voicing.map((n) => n + 12), 36, 84, 72)!.every((n, i) => Math.abs(n - (voicing[i] + 12)) <= 12)).toBe(true);
    expect(stackVoicing([4, 10, 1, 6], null, 48, 55, 60)).toBeNull();
  });
});

describe("the genre pack's chord substitutions", () => {
  const file = (extra: object) => ({ ...(JSON.parse(JSON.stringify(funkJson)) as object), ...extra });

  it("says which roots the band may change: tritone substitutes in jazz, none in funk and blues rock", () => {
    expect(getGenre("jazz").musicians.substitutions).toEqual(["tritone"]);
    expect(getGenre("funk").musicians.substitutions).toEqual([]);
    expect(getGenre("blues-rock").musicians.substitutions).toEqual([]);
  });

  it("is optional, and refuses a substitution it doesn't know or one listed twice", () => {
    expect(loadGenre(file({ musicians: undefined })).musicians.substitutions).toEqual([]);
    expect(loadGenre(file({ musicians: { answers: ["bass"] } })).musicians.substitutions).toEqual([]);
    expect(loadGenre(file({ musicians: { substitutions: ["tritone"] } })).musicians.substitutions).toEqual(["tritone"]);
    expect(() => loadGenre(file({ musicians: { substitutions: ["relative"] } }))).toThrow(/musicians\.substitutions/);
    expect(() => loadGenre(file({ musicians: { substitutions: ["tritone", "tritone"] } }))).toThrow(/musicians\.substitutions/);
    expect(() => loadGenre(file({ musicians: { substitutions: "tritone" } }))).toThrow(/musicians\.substitutions/);
  });

  it("is in the pack's schema, with the same names", () => {
    const musicians = (schemaJson as unknown as { properties: { musicians: { properties: Record<string, { items?: { enum?: string[] } }> } } }).properties.musicians;
    expect(musicians.properties.substitutions.items?.enum).toEqual(["tritone"]);
  });
});

describe("settling the band's chords", () => {
  const span = (start: number, dur: number, chord: string): SlotSpan => ({ start, dur, chord });
  const choice = (slot: number, kind: HarmonyChoice["kind"], chord: string): HarmonyChoice => ({ slot, kind, chord, reason: "", evidence: ["n1"] });
  const intention = (role: Part, harmony?: HarmonyChoice[]) => ({ role, harmony }) as unknown as RoleIntention;
  const snap = (slots: SlotSpan[], over: Partial<Record<keyof Snapshot, unknown>> = {}) => {
    const base = { bar: 9, slots, referenceSlots: slots, next: "Cmaj7", active: ["drums", "bass", "chords"], substitutions: ["tritone"], live: false, harmony: true, ...over };
    return { heard: base.active, ...base } as unknown as Snapshot;
  };
  const DOM = [span(0, 4, "G7")];
  const both = (kind: HarmonyChoice["kind"], chord: string) => ({ bass: intention("bass", [choice(0, kind, chord)]), chords: intention("chords", [choice(0, kind, chord)]) });

  it("keeps the written chords when nothing is proposed, and leaves the reference as it was", () => {
    const s = snap(DOM);
    const d = settleHarmony(s, {}, null);
    expect(d.slots).toEqual(DOM);
    expect(d.differs).toBe(false);
    expect(d.reason).toBeUndefined();
    expect(d.slots).not.toBe(s.referenceSlots);
  });

  it("colours a dominant when the bass and the keys both propose it, and says so", () => {
    const s = snap(DOM);
    const d = settleHarmony(s, both("colour", "G7b9"), null);
    expect(d.slots).toEqual([{ start: 0, dur: 4, chord: "G7b9", voicing: "colour" }]);
    expect(d.differs).toBe(true);
    expect(d.rootChange).toBe(false);
    expect(d.reason).toBe("Band coloured G7 as G7♭9");
    // The written chord is where it was.
    expect(s.referenceSlots).toEqual(DOM);
  });

  it("takes a proposal from the roles that sound the chords, whatever order they arrive in", () => {
    const a = settleHarmony(snap(DOM), both("colour", "G7b9"), null);
    const { bass, chords } = both("colour", "G7b9");
    expect(settleHarmony(snap(DOM), { chords, bass }, null)).toEqual(a);
    // The pad, the guitar and the drums aren't asked.
    expect(settleHarmony(snap(DOM), { ...both("colour", "G7b9"), guitar: intention("guitar", [choice(0, "tritone", "Db7")]) }, null)).toEqual(a);
  });

  it("keeps the written chord when the voters disagree or one of them has nothing to say", () => {
    const split = { bass: intention("bass", [choice(0, "colour", "G7b9")]), chords: intention("chords", [choice(0, "tritone", "Db7")]) };
    expect(settleHarmony(snap(DOM), split, null).slots).toEqual(DOM);
    const quiet = { bass: intention("bass", [choice(0, "colour", "G7b9")]), chords: intention("chords") };
    expect(settleHarmony(snap(DOM), quiet, null).slots).toEqual(DOM);
    // A voter that isn't playing the bar doesn't hold the others up.
    expect(settleHarmony(snap(DOM, { active: ["drums", "chords"] }), { chords: intention("chords", [choice(0, "colour", "G7b9")]) }, null).slots[0].chord).toBe("G7b9");
  });

  it("checks a proposal against the written chord, whoever made it", () => {
    for (const [kind, chord] of [["colour", "A7b9"], ["colour", "G7"], ["tritone", "Eb7"], ["guide", "G9"]] as const) expect(settleHarmony(snap(DOM), both(kind, chord), null).slots).toEqual(DOM);
  });

  it("changes a root only when the player allowed it and the genre permits it, and every pitched role has proposed it", () => {
    const sub = both("tritone", "Db7");
    const d = settleHarmony(snap(DOM), sub, null);
    expect(d.slots[0]).toEqual({ start: 0, dur: 4, chord: "Db7" });
    expect(d.rootChange).toBe(true);
    expect(d.reason).toBe("Band took G7 as D♭7");
    // Not permitted (the setting is off, or the genre doesn't allow it): the written chord.
    expect(settleHarmony(snap(DOM, { substitutions: [] }), sub, null).slots).toEqual(DOM);
    // A voter that isn't in the intentions (it failed, or fell back) has not proposed it.
    expect(settleHarmony(snap(DOM), { bass: sub.bass }, null).slots).toEqual(DOM);
    // The coordinator refuses it when a pitched role can't play it.
    expect(settleHarmony(snap(DOM), sub, null, { rootChange: false }).slots).toEqual(DOM);
  });

  it("keeps the guide tones' chord as it was written, so the keys play only what both chords share", () => {
    const d = settleHarmony(snap(DOM, { substitutions: [] }), both("guide", "G7"), null);
    expect(d.slots).toEqual([{ start: 0, dur: 4, chord: "G7", voicing: "guide" }]);
    expect(d.differs).toBe(false);
    expect(d.rootChange).toBe(false);
    expect(d.reason).toBe("Keys kept to the guide tones of G7");
  });

  it("leaves a written slash bass, and anything that isn't a dominant going to a major tonic, alone", () => {
    expect(settleHarmony(snap([span(0, 4, "G7/B")]), both("colour", "G7b9"), null).slots[0].chord).toBe("G7/B");
    expect(settleHarmony(snap(DOM, { next: "Cm7" }), both("colour", "G7b9"), null).slots[0].chord).toBe("G7");
    expect(settleHarmony(snap([span(0, 4, "Dm7")], { next: "G7" }), both("colour", "Dm7b9"), null).slots[0].chord).toBe("Dm7");
    expect(settleHarmony(snap([span(0, 4, "G7b9")]), both("colour", "G7b9"), null).slots[0].voicing).toBeUndefined();
  });

  it("changes nothing while the follower owns the harmony", () => {
    const s = snap(DOM, { live: true });
    expect(settleHarmony(s, both("colour", "G7b9"), null).slots).toEqual(DOM);
    expect(proposeHarmony(s)).toBeUndefined();
    expect(proposeHarmony(snap(DOM, { harmony: false, past: [] }))).toBeUndefined();
  });

  it("leads a b9 down into the tonic: in the same bar when it follows, else in the next bar", () => {
    const within = settleHarmony(snap([span(0, 2, "G7"), span(2, 2, "Cmaj7")]), both("colour", "G7b9"), null);
    expect(within.slots.map((x) => [x.chord, x.voicing, x.from])).toEqual([["G7b9", "colour", undefined], ["Cmaj7", "resolve", 8]]);
    expect(within.resolving).toBeNull();
    const across = settleHarmony(snap(DOM), both("colour", "G7b9"), null);
    expect(across.resolving).toEqual({ bar: 10, from: 8, tonic: "Cmaj7" });
    // The next bar takes it up when it is the tonic it was led into, and only then.
    const pending: Resolving = across.resolving!;
    const tonic = snap([span(0, 4, "Cmaj7")], { bar: 10, next: "Cmaj7" });
    expect(settleHarmony(tonic, {}, pending).slots[0]).toEqual({ start: 0, dur: 4, chord: "Cmaj7", voicing: "resolve", from: 8 });
    expect(settleHarmony(snap([span(0, 4, "Fmaj7")], { bar: 10 }), {}, pending).slots[0].voicing).toBeUndefined();
    expect(settleHarmony(snap([span(0, 4, "Cmaj7")], { bar: 11 }), {}, pending).slots[0].voicing).toBeUndefined();
  });

  it("is a bar's chords, parsed, for whoever plays or reads them", () => {
    expect(performedChords(undefined)).toBeNull();
    expect(performedChords([])).toBeNull();
    const chords = performedChords([span(0, 2, "Db7"), span(2, 2, "Cmaj7")])!;
    expect(chords.map((x) => [x.start, x.dur, x.chord.symbol])).toEqual([[0, 2, "Db7"], [2, 2, "Cmaj7"]]);
    const ctx = { bar: 3, harmony: false, slots: [{ start: 0, dur: 4, chord: parseChord("G7") }] } as unknown as BarContext;
    const same = performedContext(ctx, [{ start: 0, dur: 4, chord: "G7" }]);
    expect(same.harmony).toBe(true);
    expect(same.slots[0].chord).toBe(ctx.slots[0].chord);
    const played = performedContext(ctx, [{ start: 0, dur: 4, chord: "G7b9", voicing: "colour" }, ]);
    expect(played.slots[0]).toMatchObject({ chord: { symbol: "G7b9" }, voicing: "colour" });
    expect(played.slots[0].from).toBeUndefined();
    expect(ctx.harmony).toBe(false);
  });
});

describe("what the older versions do not have", () => {
  it("gives no slots to a plan of the pass-through or listening musicians, or with the musicians off", () => {
    const spec = SONGS.find((x) => x.genre === "jazz")!;
    for (const musicians of [undefined, { version: PASS_THROUGH_VERSION }, { version: LISTENING_VERSION }]) {
      const { plans } = playSong(spec, musicians ? { musicians } : {}, 24);
      expect(plans.length).toBeGreaterThan(8);
      for (const p of plans) {
        expect(p.slots).toBeUndefined();
        expect(p.referenceSlots).toBeUndefined();
      }
    }
    // From version 3 every bar with chords has them as slots (the count-in has none to play).
    const v3 = playSong(spec, { musicians: { version: HARMONY_VERSION } }, 24).plans;
    for (const p of v3) {
      if (p.chords.length) expect(p.slots!.map((x) => x.chord)).toEqual(p.chords);
      else expect(p.slots).toBeUndefined();
    }
    expect(v3.filter((p) => p.slots).length).toBeGreaterThan(8);
  });
});

describe("Allow chord substitutions, recorded", () => {
  const BAND: Part[] = ["drums", "bass", "chords"];
  const setup = {
    chart: CADENCE, genre: "jazz", swing: null, band: defaultBand(BAND), seed: 5, countIn: 0, config: { loop: true }, leader: "none", everyBars: 1, musicians: { version: HARMONY_VERSION },
  } as ConstructorParameters<typeof SessionRecorder>[0];

  it("lands on the bar after it was set, comes off the same way, and plays back from the session exactly", async () => {
    const rec = new SessionRecorder(setup);
    const engine = new Engine(loadChart(CADENCE), { seed: 5, genre: getGenre("jazz"), config: { loop: true }, countIn: 0, band: defaultBand(BAND), musicians: { version: HARMONY_VERSION } });
    const tracker = new NoteTracker();
    engine.listenTo(tracker);
    const live: BarPlan[] = [];
    for (let b = 0; b < 26; b++) {
      const plan = engine.nextBar()!;
      live.push(plan);
      rec.bar(plan);
      for (const n of voiced(plan.bar)) {
        tracker.noteOn(plan.bar * BPB + n.at, n.note, 90);
        tracker.noteOff(plan.bar * BPB + n.at + n.dur, n.note);
        rec.note(plan.bar * BPB + n.at, n.note, 90);
        rec.note(plan.bar * BPB + n.at + n.dur, n.note, 0);
      }
      if (b === 3) engine.setSubstitutions(true);
      if (b === 15) engine.setSubstitutions(false);
    }
    const file = rec.finish(engine);
    expect(engine.controls.filter((c) => c.kind === "substitutions")).toEqual([{ at: expect.any(Number), kind: "substitutions", on: true }, { at: expect.any(Number), kind: "substitutions", on: false }]);
    expect(file.controls.filter((c) => c.kind === "substitutions").map((c) => (c as { on: boolean }).on)).toEqual([true, false]);
    // On from the next bar, off from the next: Db7 in the passes between, the written chord and the guide tones after.
    const taken = live.filter((p) => symbols(p).includes("Db7")).map((p) => p.bar);
    expect(taken).toEqual([9, 13]);
    expect(symbols(live[17])).toEqual(["G7"]);
    expect(live[17].slots![0].voicing).toBe("guide");
    // The session's summary of a bar says what the band played in place of the written chord, and why: only where it did.
    expect(file.bars.filter((b) => b.performed).map((b) => [b.bar, b.chords, b.performed, b.reason])).toEqual([
      [9, ["G7"], ["Db7"], "Band took G7 as D♭7"],
      [13, ["G7"], ["Db7"], "Band took G7 as D♭7"],
      [17, ["G7"], ["G7"], "Keys kept to the guide tones of G7"],
      [21, ["G7"], ["G7"], "Keys kept to the guide tones of G7"],
      [25, ["G7"], ["G7"], "Keys kept to the guide tones of G7"],
    ]);

    const replay = await replaySession(file);
    expect(replay.mismatches).toEqual([]);
    for (const [i, p] of replay.plans.entries()) {
      expect(p.slots).toEqual(live[i].slots);
      expect(p.referenceSlots).toEqual(live[i].referenceSlots);
      expect(p.events).toEqual(live[i].events);
      expect(p.commit!.plan).toEqual(live[i].commit!.plan);
    }
  });

  it("plays the written roots when the setting is never touched, and a session from before it still plays", async () => {
    const rec = new SessionRecorder(setup);
    const engine = new Engine(loadChart(CADENCE), { seed: 5, genre: getGenre("jazz"), config: { loop: true }, countIn: 0, band: defaultBand(BAND), musicians: { version: HARMONY_VERSION } });
    const tracker = new NoteTracker();
    engine.listenTo(tracker);
    const live: BarPlan[] = [];
    for (let b = 0; b < 18; b++) {
      const plan = engine.nextBar()!;
      live.push(plan);
      rec.bar(plan);
      for (const n of voiced(plan.bar)) {
        tracker.noteOn(plan.bar * BPB + n.at, n.note, 90);
        tracker.noteOff(plan.bar * BPB + n.at + n.dur, n.note);
        rec.note(plan.bar * BPB + n.at, n.note, 90);
        rec.note(plan.bar * BPB + n.at + n.dur, n.note, 0);
      }
    }
    expect(engine.controls.some((c) => c.kind === "substitutions")).toBe(false);
    expect(live.some((p) => symbols(p).includes("Db7"))).toBe(false);
    expect((await replaySession(rec.finish(engine))).mismatches).toEqual([]);
  });
});

describe("review of the harmony (increment 3a)", () => {
  const c = parseChord;
  const span = (start: number, dur: number, chord: string): SlotSpan => ({ start, dur, chord });
  const choice = (slot: number, kind: HarmonyChoice["kind"], chord: string): HarmonyChoice => ({ slot, kind, chord, reason: "", evidence: ["n1"] });
  const intention = (role: Part, harmony?: HarmonyChoice[]) => ({ role, harmony }) as unknown as RoleIntention;
  const snap = (slots: SlotSpan[], over: Partial<Record<keyof Snapshot, unknown>> = {}) => {
    const base = { bar: 9, slots, referenceSlots: slots, next: "Cmaj7", active: ["drums", "bass", "chords"], substitutions: ["tritone"], live: false, harmony: true, ...over };
    return { heard: base.active, ...base } as unknown as Snapshot;
  };
  const DOM = [span(0, 4, "G7")];
  const bass = (kind: HarmonyChoice["kind"], chord: string) => ({ bass: intention("bass", [choice(0, kind, chord)]) });

  describe("who is there to play a colour or the guide tones", () => {
    it("claims neither when no role in the bar comps: a bass and drums alone have nothing of them to play", () => {
      const lonely = { active: ["drums", "bass"] };
      for (const [kind, chord] of [["colour", "G7b9"], ["guide", "G7"]] as const) {
        const d = settleHarmony(snap(DOM, lonely), bass(kind, chord), null);
        expect(d.slots).toEqual(DOM);
        expect(d.changes).toEqual([]);
        expect(d.reason).toBeUndefined();
        expect(d.resolving).toBeNull();
      }
      // A root change is the bass's own when it is the only pitched role: that one is still taken.
      expect(settleHarmony(snap(DOM, lonely), bass("tritone", "Db7"), null).slots[0].chord).toBe("Db7");
    });

    it("claims them when the bar has a guitar and no keys, and names the guitar", () => {
      const withGuitar = { active: ["drums", "bass", "guitar"] };
      const colour = settleHarmony(snap(DOM, withGuitar), bass("colour", "G7b9"), null);
      expect(colour.slots[0]).toEqual({ start: 0, dur: 4, chord: "G7b9", voicing: "colour" });
      expect(colour.reason).toBe("Band coloured G7 as G7♭9");
      const guide = settleHarmony(snap(DOM, { ...withGuitar, substitutions: [] }), bass("guide", "G7"), null);
      expect(guide.slots[0].voicing).toBe("guide");
      expect(guide.reason).toBe("Guitar kept to the guide tones of G7");
    });

    it("names every role that comps, and only those", () => {
      const keys = { bass: intention("bass", [choice(0, "guide", "G7")]), chords: intention("chords", [choice(0, "guide", "G7")]) };
      const named = (active: string[]) => settleHarmony(snap(DOM, { active, substitutions: [] }), keys, null).reason;
      expect(named(["drums", "bass", "chords"])).toBe("Keys kept to the guide tones of G7");
      expect(named(["drums", "bass", "chords", "guitar"])).toBe("Keys and guitar kept to the guide tones of G7");
      expect(named(["drums", "bass", "chords", "guitar", "pad", "percussion"])).toBe("Keys, guitar and pad kept to the guide tones of G7");
    });

    it("names only the compers the player can hear: a guitar muted on Stage isn't in the reason, and with every comper muted there is nothing to announce", () => {
      const keys = { bass: intention("bass", [choice(0, "guide", "G7")]), chords: intention("chords", [choice(0, "guide", "G7")]) };
      const named = (active: string[], heard: string[]) => settleHarmony(snap(DOM, { active, heard, substitutions: [] }), keys, null);
      const all = ["drums", "bass", "chords", "guitar", "pad", "percussion"];
      expect(named(all.slice(0, 4), ["drums", "bass", "chords"]).reason).toBe("Keys kept to the guide tones of G7");
      expect(named(all.slice(0, 5), ["drums", "bass", "chords", "pad"]).reason).toBe("Keys and pad kept to the guide tones of G7");
      expect(named(all.slice(0, 4), ["drums", "bass", "guitar"]).reason).toBe("Guitar kept to the guide tones of G7");
      // The band still performs the guide voicing: a mute is post-engine, so what the band plays doesn't depend on who is heard.
      const muted = named(all.slice(0, 4), ["drums", "bass"]);
      expect(muted.slots[0].voicing).toBe("guide");
      expect(muted.changes.length).toBe(1);
      expect(muted.reason).toBeUndefined();
      // A role that is heard but not in the bar can't be named either.
      expect(named(["drums", "bass", "chords"], all).reason).toBe("Keys kept to the guide tones of G7");
    });

    it("plays out the same in a song: a bass and drums alone leave the written G7 and say nothing; with a guitar the b9 is the guitar's", () => {
      const lonely = jam(held, { allow: true, band: ["drums", "bass"] });
      expect(symbols(lonely.plans[FIRST])).toEqual(["G7"]);
      expect(lonely.plans.some((p) => p.commit?.plan.reason || p.commit?.plan.harmony)).toBe(false);
      const guitar = jam(held, { allow: true, band: ["drums", "bass", "guitar"] });
      expect(symbols(guitar.plans[FIRST])).toEqual(["G7b9"]);
      expect(guitar.plans[FIRST].commit!.plan.reason).toBe("Band coloured G7 as G7♭9");
      // The b9 (A flat) is in the guitar's notes; the bass stays on the G.
      expect(pcs(part(guitar.plans[FIRST], "guitar")).has(8)).toBe(true);
      expect(pcs(before(part(guitar.plans[FIRST], "bass"), 3)).has(8)).toBe(false);
    });
  });

  describe("what a dominant resolves to", () => {
    it("is a major chord with its root in the bass: over another bass the b9 does not fall to the tonic's fifth", () => {
      expect(resolvesTo(c("G7"), c("C"))).toBe(true);
      expect(resolvesTo(c("G7"), c("Cmaj7"))).toBe(true);
      expect(resolvesTo(c("G7"), c("C/E"))).toBe(false);
      expect(resolvesTo(c("G7"), c("Cmaj7/G"))).toBe(false);
      expect(resolvesTo(c("G7"), c("C/C"))).toBe(true);
    });

    it("leaves the written G7 alone ahead of a C/E, whoever proposes", () => {
      const both = { bass: intention("bass", [choice(0, "colour", "G7b9")]), chords: intention("chords", [choice(0, "colour", "G7b9")]) };
      expect(settleHarmony(snap(DOM, { next: "C/E" }), both, null).slots).toEqual(DOM);
      expect(settleHarmony(snap(DOM, { next: "C" }), both, null).slots[0].chord).toBe("G7b9");
    });
  });

  describe("a sharp key keeps its sharps", () => {
    it("spells the colour and the substitute after the chord as it was written", () => {
      expect(flat9Symbol(c("F#7"))).toBe("F#7b9");
      expect(flat9Symbol(c("C#7"))).toBe("C#7b9");
      expect(flat9Symbol(c("Gb7"))).toBe("Gb7b9");
      expect(flat9Symbol(c("G7"))).toBe("G7b9");
      expect(tritoneSymbol(c("F#7"))).toBe("C7");
      expect(tritoneSymbol(c("C#7"))).toBe("G7");
      expect(tritoneSymbol(c("G#7"))).toBe("D7");
      // A natural root still takes the flat name, as before.
      expect(tritoneSymbol(c("G7"))).toBe("Db7");
      expect(tritoneSymbol(c("A7"))).toBe("Eb7");
      // Spelled either way it is the same chord.
      expect(c(flat9Symbol(c("F#7"))).root).toBe(6);
      expect(displayChord(flat9Symbol(c("F#7")))).toBe("F♯7♭9");
    });

    it("colours F#7 into Bmaj7 and C#7 into F#maj7 as written, and resolves the b9 into the tonic", () => {
      for (const [chords, written, tonic, bar] of [
        [["C#m7", "F#7", "Bmaj7", "Bmaj7"], "F#7", "Bmaj7", { b9: 67, arrive: 66 }],
        [["G#m7", "C#7", "F#maj7", "F#maj7"], "C#7", "F#maj7", { b9: 62, arrive: 61 }],
      ] as const) {
        const raw: ChartJSON = { ...CADENCE, key: `${tonic.slice(0, 2)} major`, sections: [{ name: "A", bars: 4, chords: [...chords] }] };
        const player: Player = (n) => (inDominant(n) ? [{ at: 0, note: bar.b9, dur: 2 }] : inTonic(n) ? [{ at: 0, note: bar.arrive, dur: 2 }] : []);
        const got = jam(player, { allow: true, raw }).plans[FIRST];
        expect(symbols(got)).toEqual([`${written}b9`]);
        expect(got.referenceSlots!.map((s) => s.chord)).toEqual([written]);
        expect(got.commit!.plan.reason).toBe(`Band coloured ${displayChord(written)} as ${displayChord(`${written}b9`)}`);
        expect(got.commit!.plan.reason).not.toMatch(/[♭]7/);
      }
    });

    it("settles the substitute with its sharp-key spelling too", () => {
      const sharp = [span(0, 4, "F#7")];
      const both = (chord: string) => ({ bass: intention("bass", [choice(0, "tritone", chord)]), chords: intention("chords", [choice(0, "tritone", chord)]) });
      const d = settleHarmony(snap(sharp, { next: "Bmaj7" }), both("C7"), null);
      expect(d.slots[0].chord).toBe("C7");
      expect(d.reason).toBe("Band took F♯7 as C7");
      // The old flat spelling of the written chord is not what was proposed.
      expect(settleHarmony(snap(sharp, { next: "Bmaj7" }), both("Gb7"), null).slots).toEqual(sharp);
    });
  });

  describe("a guitar's grip after a hinted slot", () => {
    const g = getGenre("jazz");
    const lo = g.guitar!.range[0];
    const ctxOf = (chord: string, hint?: "colour"): BarContext => ({
      bar: 5, kind: "play", section: "A", barInSection: 1, sectionBars: 8, barInPhrase: 1, phraseBars: 4, lastBarOfSection: false, level: 2,
      feel: "normal", parts: ["guitar"], band: g.band, slots: [{ start: 0, dur: 4, chord: c(chord), ...(hint ? { voicing: hint } : {}) }], next: c("Cmaj7"),
      bpb: 4, genre: g, seed: 3, stingers: [], cymbal: "ride", ending: null, firstChord: c("Dm7"),
    });

    it("keeps the root of the grip it was last in, and picks the next grip near that, not near a guide tone", () => {
      // A G7 grip, a hinted D7b9 (its lowest note is a guide tone, F sharp or C), then an A minor grip: the A has two octaves to be played from.
      const a = realizeRole("guitar", ctxOf("G7"));
      const grip = a.nextMemory.voicing![0];
      expect(grip % 12).toBe(7);
      expect(a.nextMemory.root).toBeUndefined();

      const b = realizeRole("guitar", ctxOf("D7b9", "colour"), a.nextMemory);
      // The hinted voicing is the guide tones and the b9: its lowest note is not a root.
      const guide = b.nextMemory.voicing![0];
      expect([0, 6]).toContain(guide % 12);
      expect(b.nextMemory.root).toBe(grip);
      // A second hinted slot in a row carries it on.
      expect(realizeRole("guitar", ctxOf("D7b9", "colour"), b.nextMemory).nextMemory.root).toBe(grip);

      const next = realizeRole("guitar", ctxOf("Am7"), b.nextMemory);
      const root = next.nextMemory.voicing![0];
      expect(root % 12).toBe(9);
      expect(next.nextMemory.root).toBeUndefined();
      // The octave of A nearest the G7 grip's root, among those a guitarist plays a grip from.
      const low = lo + ((((9 - lo) % 12) + 12) % 12);
      const candidates = [low, low + 12];
      const near = (to: number) => candidates.reduce((x, y) => (Math.abs(y - to) < Math.abs(x - to) ? y : x));
      expect(root).toBe(near(grip));
      // Chosen near the guide tone instead (what the lowest note of the last voicing used to stand for), it would have been the other octave.
      expect(near(guide)).not.toBe(root);
    });

    it("leaves memory as it was for a guitar that never meets a hint", () => {
      let memory = realizeRole("guitar", ctxOf("Dm7")).nextMemory;
      for (const chord of ["G7", "Cmaj7", "Dm7"]) {
        memory = realizeRole("guitar", ctxOf(chord), memory).nextMemory;
        expect(Object.keys(memory).sort()).toEqual(["voicing"]);
      }
    });
  });
});
