// v0.7.1, increment 3b: the comping slots, and the guitar, the pad and the
// percussion with policies of their own (policy version 4). The assertions are
// on the notes the band plays, bar by bar, not on what a policy said: who owns
// a slot is read off the events keys and guitar sounded, as a listener would.
import { describe, expect, it } from "vitest";
import { defaultBand } from "../src/core/band";
import { COMPING_SLOTS, GHOST_VEL, isGhost, settleComping, slotKind, type CompingOrder } from "../src/core/comping";
import { loadChart, type ChartJSON } from "../src/core/chart";
import { Engine, type BarContext, type BarPlan } from "../src/core/engine";
import { NoteTracker } from "../src/core/features";
import { loadGenre } from "../src/core/genre";
import { getGenre } from "../src/core/genres";
import { GrooveGenerator, PERC, realizeRole } from "../src/core/groove";
import { settleHarmony } from "../src/core/harmony";
import { ACCENT_VEL, COMPING_VERSION, Ensemble, HARMONY_VERSION, MUSICIAN_VERSIONS, reasonFor, type Draft, type EnsemblePlan, type HarmonyChoice, type PlayedAction, type RoleIntention, type SlotSpan, type Snapshot } from "../src/core/musicians";
import { COMPING_POLICIES } from "../src/core/policies";
import type { NoteEvent, Part } from "../src/core/types";
import funkJson from "../../genres/funk.json";
import schemaJson from "../../schema/genre.schema.json";
import baselineJson from "./fixtures/musicians-baseline.json";
import { applySteps, barHashes, engineFor, SONGS, type SongSpec } from "./musicians-songs";

const BPB = 4;
const baseline = baselineJson as Record<string, string[]>;
const KEYS_GUITAR: Part[] = ["drums", "bass", "chords", "guitar"];

const part = (p: BarPlan, role: Part): NoteEvent[] => p.events.filter((e) => e.part === role);
const key = (start: number) => Math.round(start * 1000) / 1000;
/** The attacks of a role in a bar by start: sounded when any of its notes is a stroke, ghost when all of them are scratches. */
function attacks(events: readonly NoteEvent[]): Map<number, "sounded" | "ghost"> {
  const out = new Map<number, "sounded" | "ghost">();
  for (const e of events) {
    if (e.start < -1e-6 || e.start >= BPB - 1e-6) continue;
    if (!isGhost(e.vel)) out.set(key(e.start), "sounded");
    else if (!out.has(key(e.start))) out.set(key(e.start), "ghost");
  }
  return out;
}

/** A song played from the start, a lineup at a policy version. */
function play(genre: SongSpec["genre"], lineup: Part[], version: number, seed = 1, bars = 48): BarPlan[] {
  const spec: SongSpec = { name: "rehearsal", genre, seed, lineup };
  const engine = engineFor(spec, { musicians: { version } });
  const plans: BarPlan[] = [];
  for (let b = 0; b < bars; b++) {
    const plan = engine.nextBar();
    if (!plan) break;
    plans.push(plan);
  }
  return plans;
}

/** A bar as the band drafted it: the plan the engine published, and the notes on the straight grid, before swing and humanize shift them. */
interface Raw {
  plan: BarPlan;
  draft: Draft;
}
const notes = (b: Raw, role: Part): NoteEvent[] => b.draft.events[role] ?? [];

/** A song played from the start, with each bar's draft kept: slots are settled on the grid, so they are read off the grid. */
function playRaw(genre: SongSpec["genre"], lineup: Part[], version: number, seed = 1, bars = 48): Raw[] {
  const engine = engineFor({ name: "rehearsal", genre, seed, lineup }, { musicians: { version } });
  const ensemble = (engine as unknown as { ensemble: Ensemble }).ensemble;
  const drafted = new Map<string, Draft>();
  const draft = ensemble.draft.bind(ensemble);
  ensemble.draft = (ctx, input) => {
    const d = draft(ctx, input);
    drafted.set(d.plan.id, d);
    return d;
  };
  const out: Raw[] = [];
  for (let b = 0; b < bars; b++) {
    const plan = engine.nextBar();
    if (!plan) break;
    const d = plan.commit && drafted.get(plan.commit.planId);
    if (d) out.push({ plan, draft: d });
  }
  return out;
}

/** Every bar's context, as the engine assembled it for the part generators (no player involved). */
function contexts(spec: SongSpec, bars = 40): BarContext[] {
  const gen = new GrooveGenerator();
  const out: BarContext[] = [];
  const engine = engineFor({ ...spec, steps: {} }, { generator: { generate: (ctx) => (ctx.stingersOnly ? gen.generate(ctx) : (out.push(ctx), gen.generate(ctx))) } });
  for (let b = 0; b < bars && engine.nextBar(); b++);
  return out;
}

describe("the genre pack's comping order", () => {
  const file = (extra: object) => ({ ...(JSON.parse(JSON.stringify(funkJson)) as object), ...extra });

  it("says who owns what: funk's guitar the sixteenth chop, jazz's keys the offbeats, blues rock's guitar the chug between the beats", () => {
    expect(getGenre("funk").musicians.comping).toEqual({ beat: "chords", eighth: "chords", sixteenth: "guitar" });
    // Jazz names no owner for a beat: the guitar's four to the bar sounds with the keys' downbeats, whoever strikes them.
    expect(getGenre("jazz").musicians.comping).toEqual({ eighth: "chords", sixteenth: "chords" });
    // Nor does blues rock name a beat: organ and guitar land the downbeats together, as a rock band's do, and the guitar keeps the chug between.
    expect(getGenre("blues-rock").musicians.comping).toEqual({ eighth: "guitar", sixteenth: "guitar" });
  });

  it("is optional, and refuses a slot it doesn't know or an owner that doesn't comp", () => {
    expect(loadGenre(file({ musicians: undefined })).musicians.comping).toEqual({});
    expect(loadGenre(file({ musicians: { answers: ["bass"] } })).musicians.comping).toEqual({});
    expect(loadGenre(file({ musicians: { comping: { sixteenth: "chords" } } })).musicians.comping).toEqual({ sixteenth: "chords" });
    expect(() => loadGenre(file({ musicians: { comping: { triplet: "chords" } } }))).toThrow(/musicians\.comping/);
    expect(() => loadGenre(file({ musicians: { comping: { beat: "drums" } } }))).toThrow(/musicians\.comping\.beat/);
    expect(() => loadGenre(file({ musicians: { comping: ["beat"] } }))).toThrow(/musicians\.comping/);
  });

  it("is in the pack's schema, with the same names", () => {
    const musicians = (schemaJson as unknown as { properties: { musicians: { properties: { comping: { properties: Record<string, { enum: string[] }> } } } } }).properties.musicians;
    expect(Object.keys(musicians.properties.comping.properties)).toEqual([...COMPING_SLOTS]);
    for (const slot of COMPING_SLOTS) expect(musicians.properties.comping.properties[slot].enum).toEqual(["chords", "guitar"]);
  });
});

describe("settling a slot both compers attack", () => {
  const hit = (start: number, vel: number, part: Part): NoteEvent[] => [60, 64, 67].map((note) => ({ start, dur: 0.2, note, vel, part }));
  const order: CompingOrder = { beat: "chords", eighth: "chords", sixteenth: "guitar" };

  it("tells a beat from an eighth from a sixteenth", () => {
    expect([0, 1, 3].map(slotKind)).toEqual(["beat", "beat", "beat"]);
    expect([0.5, 2.5].map(slotKind)).toEqual(["eighth", "eighth"]);
    expect([0.25, 0.75, 3.75].map(slotKind)).toEqual(["sixteenth", "sixteenth", "sixteenth"]);
  });

  it("gives each contested slot to the owner of its kind, and names who gave it up", () => {
    const keys = [...hit(1, 90, "chords"), ...hit(1.5, 90, "chords"), ...hit(1.75, 90, "chords")];
    const guitar = [...hit(1, 90, "guitar"), ...hit(1.5, 90, "guitar"), ...hit(1.75, 90, "guitar")];
    expect(settleComping(order, keys, guitar, BPB)).toEqual([
      { at: 1, kind: "beat", owner: "chords", yielded: "guitar" },
      { at: 1.5, kind: "eighth", owner: "chords", yielded: "guitar" },
      { at: 1.75, kind: "sixteenth", owner: "guitar", yielded: "chords" },
    ]);
  });

  it("leaves alone what only one of them attacks, and a stroke over a scratch", () => {
    const keys = [...hit(1.75, 90, "chords"), ...hit(2, 90, "chords")];
    const guitar = [...hit(1.25, 90, "guitar"), ...hit(2, GHOST_VEL - 14, "guitar")];
    expect(settleComping(order, keys, guitar, BPB)).toEqual([]);
  });

  it("settles two scratches too: the owner's stays, the other's goes", () => {
    const slots = settleComping(order, hit(1.25, 34, "chords"), hit(1.25, 34, "guitar"), BPB);
    expect(slots).toEqual([{ at: 1.25, kind: "sixteenth", owner: "guitar", yielded: "chords", ghost: true }]);
  });

  it("says when the owner only scratches a slot, and not when it strikes", () => {
    const struck = settleComping(order, hit(1.25, 90, "chords"), hit(1.25, 90, "guitar"), BPB);
    expect(struck).toEqual([{ at: 1.25, kind: "sixteenth", owner: "guitar", yielded: "chords" }]);
    expect("ghost" in struck[0]).toBe(false);
    const mixed = settleComping(order, [...hit(1.25, 34, "chords"), ...hit(1.75, 90, "chords")], [...hit(1.25, 34, "guitar"), ...hit(1.75, 90, "guitar")], BPB);
    expect(mixed.map((m) => [m.at, m.ghost ?? false])).toEqual([[1.25, true], [1.75, false]]);
  });

  it("settles nothing for a kind the order doesn't name, with no order at all, or for a note past the bar", () => {
    expect(settleComping({ sixteenth: "guitar" }, hit(1, 90, "chords"), hit(1, 90, "guitar"), BPB)).toEqual([]);
    expect(settleComping(undefined, hit(1, 90, "chords"), hit(1, 90, "guitar"), BPB)).toEqual([]);
    expect(settleComping(order, hit(BPB, 90, "chords"), hit(BPB, 90, "guitar"), BPB)).toEqual([]);
  });
});

describe("version 4 against the bands before it", () => {
  const roles = (a: BarPlan, b: BarPlan): Part[] => [...new Set([...a.events, ...b.events].map((e) => e.part as Part))].filter((r) => JSON.stringify(part(a, r)) !== JSON.stringify(part(b, r)));

  it("is the version a new session starts on", () => {
    expect(COMPING_VERSION).toBe(4);
    expect(MUSICIAN_VERSIONS).toContain(COMPING_VERSION);
  });

  for (const spec of SONGS) {
    it(`changes only what comps together in ${spec.name}: never the drums or the bass, and nothing a lineup without pairs to settle`, () => {
      const v3 = playSongAt(spec, HARMONY_VERSION);
      const v4 = playSongAt(spec, COMPING_VERSION);
      const lineup = new Set(v3.flatMap((p) => p.layers));
      const changed = new Set<Part>();
      for (let i = 0; i < v3.length; i++) for (const r of roles(v3[i], v4[i])) changed.add(r);
      // The kit and the bass are exactly what they were, every bar.
      expect(changed.has("drums")).toBe(false);
      expect(changed.has("bass")).toBe(false);
      // Keys and guitar only change together; the pad only by holding notes; the percussion only with a kit to listen to.
      if (changed.has("chords") || changed.has("guitar")) expect(lineup.has("chords") && lineup.has("guitar")).toBe(true);
      if (changed.has("pad")) expect(lineup.has("pad")).toBe(true);
      if (changed.has("percussion")) expect(lineup.has("percussion") && lineup.has("drums")).toBe(true);
      // And a lineup with none of those is the baseline, hash for hash.
      if (!changed.size) expect(barHashes(v4)).toEqual(baseline[spec.name]);
    });
  }

  it("leaves the funk trio, the jazz default and the blues rock trio exactly as v0.7 played them", () => {
    for (const name of ["funk trio", "funk drums, bass and keys only", "blues rock trio, no keys", "jazz default"]) {
      const spec = SONGS.find((s) => s.name === name)!;
      expect(barHashes(playSongAt(spec, COMPING_VERSION)), name).toEqual(baseline[name]);
    }
  });

  it("keeps older versions where they were, written down: the baseline holds at versions 1 to 3", () => {
    for (const version of [1, 2, 3]) for (const name of ["funk big band, trading", "jazz, all six roles", "blues rock soul band"]) {
      expect(barHashes(playSongAt(SONGS.find((s) => s.name === name)!, version)), `${name} v${version}`).toEqual(baseline[name]);
    }
  });
});

function playSongAt(spec: SongSpec, version: number): BarPlan[] {
  const engine = engineFor(spec, { musicians: { version } });
  const plans: BarPlan[] = [];
  for (let b = 0; b < 120; b++) {
    const p = engine.nextBar();
    if (!p) break;
    plans.push(p);
    applySteps(engine, spec, b);
  }
  return plans;
}

describe("Funk comping slots", () => {
  // The funk trio with a guitar. Keys' stabs and the guitar's chop collide at level 3 (steps 3, 6, 9 and 14 of the sixteen).
  const SEEDS = [1, 2, 3, 4, 5, 6];
  const runs = SEEDS.map((seed) => ({ v3: playRaw("funk", KEYS_GUITAR, HARMONY_VERSION, seed, 60), v4: playRaw("funk", KEYS_GUITAR, COMPING_VERSION, seed, 60) }));
  const order = getGenre("funk").musicians.comping!;
  const slotsOf = (r: Raw) => r.draft.plan.comping ?? [];

  it("has keys and guitar sound the same slot at the same weight in many bars of the older band, and in none of this one", () => {
    let before = 0;
    let after = 0;
    for (const { v3, v4 } of runs) {
      expect(v4.length).toBe(v3.length);
      for (let i = 0; i < v3.length; i++) {
        const same = (r: Raw) => {
          const k = attacks(notes(r, "chords"));
          const g = attacks(notes(r, "guitar"));
          return [...k].filter(([at, w]) => g.get(at) === w).length;
        };
        before += same(v3[i]);
        after += same(v4[i]);
      }
    }
    // The premise: left alone the two do collide, often; settled, they never do.
    expect(before).toBeGreaterThan(100);
    expect(after).toBe(0);
  });

  it("gives the guitar the sixteenths and the keys the beats and the eighths, and says so in the plan", () => {
    const seen = new Set<string>();
    for (const { v4 } of runs) for (const r of v4) {
      const k = attacks(notes(r, "chords"));
      const g = attacks(notes(r, "guitar"));
      const slots = slotsOf(r);
      for (const s of slots) {
        seen.add(`${s.kind}:${s.owner}`);
        expect(s.owner).toBe(order[s.kind]);
        expect(s.yielded).toBe(s.owner === "chords" ? "guitar" : "chords");
        const owner = s.owner === "chords" ? k : g;
        const gave = s.owner === "chords" ? g : k;
        // The owner attacks it; the other has at most a scratch there.
        expect(owner.has(key(s.at)), `bar ${r.plan.bar} ${s.kind} ${s.at}`).toBe(true);
        expect(gave.get(key(s.at)) ?? "ghost").toBe("ghost");
        expect(slotKind(s.at)).toBe(s.kind);
        expect(r.plan.commit!.played[s.yielded]).toBe("yield");
        expect(r.plan.commit!.plan.actions[s.yielded]).toBe("yield");
      }
      expect(slots.map((s) => s.at)).toEqual([...slots.map((s) => s.at)].sort((a, b) => a - b));
      if (r.draft.plan.comping) expect(Object.isFrozen(r.draft.plan.comping)).toBe(true);
      expect(r.plan.commit!.plan.comping).toEqual(r.draft.plan.comping);
    }
    expect([...seen].sort()).toEqual(["beat:chords", "eighth:chords", "sixteenth:guitar"]);
  });

  it("leaves no offbeat empty that either of them wanted: the owner plays it, or the other keeps a scratch", () => {
    for (const { v3, v4 } of runs) for (let i = 0; i < v3.length; i++) {
      const wanted = new Set([...attacks(notes(v3[i], "chords")).keys(), ...attacks(notes(v3[i], "guitar")).keys()]);
      const got = new Set([...attacks(notes(v4[i], "chords")).keys(), ...attacks(notes(v4[i], "guitar")).keys()]);
      // Nobody reserved anything in these bars (no player), so every slot either wanted is still sounded by someone.
      expect(v4[i].draft.plan.reply).toBeUndefined();
      expect([...wanted].filter((at) => !got.has(at)), `bar ${i}`).toEqual([]);
    }
  });

  it("changes nothing but the slots it settled: every other attack, and both players' voicings, are the older band's", () => {
    let yieldedBars = 0;
    for (const { v3, v4 } of runs) for (let i = 0; i < v3.length; i++) {
      const slots = slotsOf(v4[i]);
      if (slots.length) yieldedBars++;
      for (const role of ["chords", "guitar"] as const) {
        const older = notes(v3[i], role);
        const now = notes(v4[i], role);
        const gaveUp = (e: NoteEvent) => slots.some((s) => s.yielded === role && key(s.at) === key(e.start));
        const strokes = (evs: NoteEvent[]) => evs.filter((e) => !gaveUp(e)).map((e) => [e.start, e.note, e.vel]);
        // Where a role gave nothing up its bar is the older band's bar to the note; where it did, only the slots given up differ.
        expect(strokes(now)).toEqual(strokes(older));
        if (!slots.some((s) => s.yielded === role)) expect(now).toEqual(older);
        // The voicing the next bar is led from is the one it would have played.
        expect(v4[i].plan.commit!.memory[role]).toEqual(v3[i].plan.commit!.memory[role]);
        // A slot given up leaves the same chord on, as a scratch: the same pitches, no louder than one, and gone when it was one.
        for (const e of now.filter(gaveUp)) {
          expect(isGhost(e.vel)).toBe(true);
          expect(e.dur).toBeLessThanOrEqual(0.06 + 1e-9);
          expect(older.some((o) => key(o.start) === key(e.start) && o.note === e.note)).toBe(true);
        }
        for (const o of older.filter(gaveUp)) if (isGhost(o.vel)) expect(now.some((e) => key(e.start) === key(o.start) && e.note === o.note)).toBe(false);
      }
    }
    expect(yieldedBars).toBeGreaterThan(50);
  });

  it("yields only to an attack that sounds: the owner of every slot given up plays it", () => {
    for (const { v4 } of runs) for (const r of v4) for (const s of slotsOf(r)) {
      expect(notes(r, s.owner).some((e) => key(e.start) === key(s.at) && e.vel >= 1)).toBe(true);
    }
  });

  it("plays what the plan says whatever order the roles were asked in", () => {
    const spec: SongSpec = { name: "rehearsal", genre: "funk", seed: 3, lineup: KEYS_GUITAR };
    const ctxs = contexts(spec).filter((c) => c.kind === "play" && c.level === 3).slice(0, 6);
    expect(ctxs.length).toBeGreaterThan(0);
    for (const ctx of ctxs) {
      const forward = new Ensemble({ policies: COMPING_POLICIES });
      const reverse = new Ensemble({ policies: COMPING_POLICIES });
      const snap = forward.snapshot(ctx, { comping: true });
      const a = forward.settle(ctx, snap, forward.propose(snap, { order: [...ctx.parts] }));
      const b = reverse.settle(ctx, snap, reverse.propose(snap, { order: [...ctx.parts].reverse() }));
      expect(b.plan).toEqual(a.plan);
      expect(b.events).toEqual(a.events);
      expect(b.played).toEqual(a.played);
      expect(Object.keys(a.plan.actions)).toEqual(ctx.parts.filter((p) => a.plan.actions[p] !== undefined));
    }
  });
});

describe("Jazz comping slots", () => {
  const runs = [1, 2, 3, 4].map((seed) => ({ v3: playRaw("jazz", KEYS_GUITAR, HARMONY_VERSION, seed, 60), v4: playRaw("jazz", KEYS_GUITAR, COMPING_VERSION, seed, 60) }));
  const onBeat = (evs: NoteEvent[]) => evs.filter((e) => slotKind(e.start) === "beat");

  it("has the keys comp: they own the eighths and the sixteenths, and give up nothing", () => {
    let slots = 0;
    for (const { v3, v4 } of runs) for (let i = 0; i < v3.length; i++) {
      expect(notes(v4[i], "chords")).toEqual(notes(v3[i], "chords"));
      for (const s of v4[i].draft.plan.comping ?? []) {
        slots++;
        expect(s.owner).toBe("chords");
        expect(s.yielded).toBe("guitar");
        expect(s.kind).not.toBe("beat");
      }
    }
    expect(slots).toBeGreaterThan(0);
  });

  it("keeps the guitar's four to the bar, and gives up only an offbeat push", () => {
    let beats = 0;
    for (const { v3, v4 } of runs) for (let i = 0; i < v3.length; i++) {
      const strokes = onBeat(notes(v3[i], "guitar"));
      beats += strokes.length;
      // Every stroke the guitar played on a beat is still that stroke; the beat belongs to nobody, so nothing there is given up.
      expect(onBeat(notes(v4[i], "guitar")).map((e) => [e.start, e.note, e.vel])).toEqual(strokes.map((e) => [e.start, e.note, e.vel]));
      for (const s of v4[i].draft.plan.comping ?? []) expect(s.kind).not.toBe("beat");
    }
    expect(beats).toBeGreaterThan(100);
  });
});

describe("a note ringing across a slot its player gave up", () => {
  // No shipped pattern holds a note past the player's own next attack, so a settled slot is never crossed in a song; this is the guard,
  // asked of a guitar bar with a slot named where its held quarter rings.
  it("is cut at the slot, struck and voiced as before, and the rest of the bar is the groove's", () => {
    const base = contexts({ name: "jazz", genre: "jazz", seed: 2, lineup: KEYS_GUITAR }).find((c) => c.kind === "play")!;
    const ctx: BarContext = { ...base, level: 1, comping: true };
    const at = 0.5;
    const plain = realizeRole("guitar", ctx).events;
    const crossing = plain.filter((e) => e.start < at - 1e-6 && e.start + e.dur > at + 1e-6);
    expect(crossing.length).toBeGreaterThan(0);
    const plan: EnsemblePlan = { ...stubPlan(ctx), comping: [{ at, kind: "eighth", owner: "chords", yielded: "guitar" }] };
    const got = realizeRole("guitar", ctx, undefined, { action: "yield", plan });
    expect(got.played).toBe("yield");
    expect(got.events.length).toBe(plain.length);
    for (const o of crossing) {
      const n = got.events.find((e) => e.start === o.start && e.note === o.note)!;
      expect(n.dur).toBeCloseTo(at - o.start, 6);
      expect(n.vel).toBe(o.vel);
    }
    const rest = (evs: NoteEvent[]) => evs.filter((e) => !crossing.some((o) => o.start === e.start && o.note === e.note)).map((e) => [e.start, e.dur, e.note, e.vel]);
    expect(rest(got.events)).toEqual(rest(plain));
    expect(got.nextMemory).toEqual(realizeRole("guitar", ctx).nextMemory);
    // Without the version-4 context the plan's slots mean nothing.
    expect(realizeRole("guitar", { ...ctx, comping: undefined }, undefined, { action: "yield", plan }).events).toEqual(plain);
  });
});

describe("a note ringing across a slot where the owner only scratches", () => {
  const base = contexts({ name: "jazz", genre: "jazz", seed: 2, lineup: KEYS_GUITAR }).find((c) => c.kind === "play")!;
  const ctx: BarContext = { ...base, level: 1, comping: true };
  const at = 0.5;
  const plain = realizeRole("guitar", ctx).events;
  const slot = { at, kind: "eighth" as const, owner: "chords" as const, yielded: "guitar" as const };
  const asked = (comping: EnsemblePlan["comping"]) => realizeRole("guitar", ctx, undefined, { action: "yield", plan: { ...stubPlan(ctx), comping } });

  it("rings on: a scratch from the owner leaves the chord the guitar holds alone", () => {
    expect(plain.some((e) => e.start < at - 1e-6 && e.start + e.dur > at + 1e-6)).toBe(true);
    const got = asked([{ ...slot, ghost: true }]);
    expect(got.events).toEqual(plain);
    expect(got.nextMemory).toEqual(realizeRole("guitar", ctx).nextMemory);
    // The same slot struck by the owner cuts it, as before.
    expect(asked([slot]).events).not.toEqual(plain);
    // A scratch of the owner's among strokes: only the stroke's slot cuts.
    const later = asked([{ ...slot, ghost: true }, { ...slot, at: 1.5 }]);
    const held = (events: NoteEvent[], from: number) => events.filter((e) => e.start < from - 1e-6 && e.start + e.dur > from + 1e-6);
    expect(held(later.events, at).length).toBe(held(plain, at).length);
    for (const e of held(plain, 1.5)) expect(later.events.find((x) => x.start === e.start && x.note === e.note)!.dur).toBeCloseTo(1.5 - e.start, 6);
  });

  it("still gives up the guitar's own scratch there: the slot is the owner's", () => {
    const funk = { ...contexts({ name: "funk", genre: "funk", seed: 2, lineup: KEYS_GUITAR }).find((c) => c.kind === "play")!, level: 1, comping: true } as BarContext;
    const own = realizeRole("guitar", funk).events;
    const scratch = [...attacks(own)].find(([, w]) => w === "ghost")!;
    expect(scratch).toBeTruthy();
    const got = realizeRole("guitar", funk, undefined, { action: "yield", plan: { ...stubPlan(funk), comping: [{ ...slot, at: scratch[0], ghost: true }] } });
    expect(got.played).toBe("yield");
    expect(attacks(got.events).has(scratch[0])).toBe(false);
    expect([...attacks(got.events)].filter(([k]) => k !== scratch[0])).toEqual([...attacks(own)].filter(([k]) => k !== scratch[0]));
  });
});

describe("Blues rock comping slots", () => {
  // Organ and guitar land the beats together, the way a rock band's do; the guitar's chug owns the offbeats between them.
  const BLUES: Part[] = ["drums", "bass", "chords", "guitar"];
  const runs = [1, 2, 3, 4].map((seed) => ({ v3: playRaw("blues-rock", BLUES, HARMONY_VERSION, seed, 60), v4: playRaw("blues-rock", BLUES, COMPING_VERSION, seed, 60) }));
  const sounded = (r: Raw, role: Part) => [...attacks(notes(r, role))].filter(([, w]) => w === "sounded").length;

  it("gives the guitar the offbeats and names no owner for a beat", () => {
    const kinds = new Set<string>();
    for (const { v4 } of runs) for (const r of v4) for (const s of r.draft.plan.comping ?? []) {
      kinds.add(`${s.kind}:${s.owner}`);
      expect(s.owner).toBe("guitar");
      expect(s.yielded).toBe("chords");
      expect(s.kind).not.toBe("beat");
    }
    expect(kinds.size).toBeGreaterThan(0);
  });

  it("keeps every stroke on a beat, the keys' and the guitar's, and the guitar's whole chug", () => {
    let beats = 0;
    for (const { v3, v4 } of runs) for (let i = 0; i < v3.length; i++) {
      for (const role of ["chords", "guitar"] as const) {
        const onBeat = (r: Raw) => notes(r, role).filter((e) => slotKind(e.start) === "beat").map((e) => [e.start, e.note, e.vel]);
        expect(onBeat(v4[i])).toEqual(onBeat(v3[i]));
        beats += onBeat(v3[i]).length;
      }
      // The guitar gives up nothing; the keys only the offbeats the guitar chugs on.
      expect(notes(v4[i], "guitar")).toEqual(notes(v3[i], "guitar"));
    }
    expect(beats).toBeGreaterThan(500);
  });

  it("leaves the organ most of its strokes, and the guitar all of them", () => {
    let k3 = 0, k4 = 0, g3 = 0, g4 = 0;
    for (const { v3, v4 } of runs) for (let i = 0; i < v3.length; i++) {
      k3 += sounded(v3[i], "chords"); k4 += sounded(v4[i], "chords");
      g3 += sounded(v3[i], "guitar"); g4 += sounded(v4[i], "guitar");
    }
    expect(g4).toBe(g3);
    expect(k4).toBeLessThan(k3);
    expect(k4 / k3).toBeGreaterThan(0.9);
  });
});

/** The funk trio's two-bar call and answer, with a pretend player: a figure that leaves its last beat open, repeated. */
describe("the catch, with every comper in the room", () => {
  const ONE_BAR = [0, 0.75, 1.25, 1.5, 2, 2.75];
  const jam = (lineup: Part[], version: number, bars = 14) => {
    const spec: SongSpec = { name: "catch", genre: "funk", seed: 7, lineup };
    const engine = engineFor(spec, { musicians: { version } });
    const tracker = new NoteTracker();
    engine.listenTo(tracker);
    const plans: BarPlan[] = [];
    for (let b = 0; b < bars; b++) {
      const plan = engine.nextBar();
      if (!plan) break;
      plans.push(plan);
      if (plan.bar >= 4) for (const at of ONE_BAR) (tracker.noteOn(plan.bar * BPB + at, 60 + Math.round(at * 4), 90), tracker.noteOff(plan.bar * BPB + at + 0.2, 60 + Math.round(at * 4)));
    }
    return plans;
  };
  const ALL: Part[] = ["drums", "bass", "chords", "guitar", "pad"];

  it("has keys, guitar and pad all leave the open beat to the drums, and says so by name", () => {
    const plans = jam(ALL, COMPING_VERSION);
    const caught = plans.filter((p) => p.commit?.played.drums === "catch");
    expect(caught.length).toBeGreaterThan(0);
    for (const p of caught) {
      expect(p.commit!.plan.reply).toEqual({ role: "drums", from: 3, to: 4 });
      for (const role of ["chords", "guitar", "pad"] as const) {
        // Nothing struck in the window, nothing ringing into it.
        expect(part(p, role).filter((e) => e.start >= 2.95 && e.start < 4), `${role} bar ${p.bar}`).toEqual([]);
        expect(part(p, role).filter((e) => e.start < 2.95 && e.start + e.dur > 3.1), `${role} bar ${p.bar}`).toEqual([]);
        expect(p.commit!.played[role]).toBe("clear");
      }
      expect(p.commit!.plan.reason).toBe("Keys, guitar and pad left beat four to the drums");
    }
  });

  it("says keys and guitar when that is who comps, and nobody when nobody does", () => {
    const pair = jam(KEYS_GUITAR, COMPING_VERSION).find((p) => p.commit?.played.drums === "catch")!;
    expect(pair.commit!.plan.reason).toBe("Keys and guitar left beat four to the drums");
    expect(part(pair, "guitar").filter((e) => e.start >= 2.95 && e.start < 4)).toEqual([]);
    const alone = jam(["drums", "bass"], COMPING_VERSION).find((p) => p.commit?.played.drums === "catch")!;
    expect(alone.commit!.plan.reason).toBe("Drums caught beat four");
  });

  it("does not ask the guitar or the pad to leave before version 4, and does not say they did", () => {
    const old = jam(ALL, HARMONY_VERSION).find((p) => p.commit?.played.drums === "catch")!;
    expect(old.commit!.plan.reason).toBe("Keys left beat four to the drums");
    expect(part(old, "guitar").some((e) => e.start >= 2.95 && e.start < 4)).toBe(true);
  });

  describe("the reason names a role only when it left the beat", () => {
    const note = (start: number, dur: number, part: Part): NoteEvent => ({ start, dur, note: 60, vel: 90, part });
    const plan = (active: Part[]): EnsemblePlan => ({ id: "9.0", bar: 9, revision: 0, slots: [], active, heard: active, actions: {}, reply: { role: "drums", from: 3, to: 4 } });
    const played = (extra: Partial<Record<Part, PlayedAction>> = {}): Partial<Record<Part, PlayedAction>> => ({ drums: "catch", ...extra });

    it("names them all when every comper has nothing sounding in the beat", () => {
      const events = { chords: [note(2, 0.5, "chords")], guitar: [note(0, 1, "guitar")], pad: [note(0, 3, "pad")] };
      expect(reasonFor(plan(["drums", "chords", "guitar", "pad"]), events, played(), true)).toBe("Keys, guitar and pad left beat four to the drums");
    });

    it("says only that the drums caught it when one comper still sounds in it, whatever its action says", () => {
      const events = { chords: [note(2, 0.5, "chords")], guitar: [note(3.25, 0.5, "guitar")] };
      expect(reasonFor(plan(["drums", "chords", "guitar"]), events, played({ chords: "clear", guitar: "clear" }), true)).toBe("Drums caught beat four");
      // A note let ring into the beat counts, a mute's tick at its edge does not.
      expect(reasonFor(plan(["drums", "chords"]), { chords: [note(2, 1.5, "chords")] }, played(), true)).toBe("Drums caught beat four");
      expect(reasonFor(plan(["drums", "chords"]), { chords: [note(2.95, 0.15, "chords")] }, played(), true)).toBe("Keys left beat four to the drums");
    });

    it("names no one for a lineup without a comper, and nothing at all when nobody caught", () => {
      expect(reasonFor(plan(["drums", "bass"]), {}, played(), true)).toBe("Drums caught beat four");
      expect(reasonFor(plan(["drums", "chords"]), { chords: [] }, { drums: "keep" }, true)).toBeNull();
    });

    it("keeps the older bands' line: it names the roles whose bar was changed", () => {
      expect(reasonFor(plan(["drums", "chords", "guitar"]), {}, played({ chords: "clear" }), false)).toBe("Keys left beat four to the drums");
      expect(reasonFor(plan(["drums", "chords", "guitar"]), {}, played(), false)).toBe("Drums caught beat four");
    });
  });
});

describe("the pad", () => {
  const spec: SongSpec = { name: "pad", genre: "jazz", seed: 15, lineup: ["drums", "bass", "chords", "pad"] };
  const ctxs = contexts(spec, 60).filter((c) => c.kind === "play");

  it("holds a note both chords of a change share through it, and strikes only what is new", () => {
    const ctx = ctxs.find((c) => c.slots.length > 1)!;
    expect(ctx).toBeDefined();
    const withComping = { ...ctx, comping: true };
    const plain = realizeRole("pad", ctx).events;
    const held = realizeRole("pad", withComping, undefined, { action: "sustain", plan: stubPlan(ctx) });
    expect(held.played).toBe("sustain");
    // Fewer attacks, the same sounding time: the notes that were struck again are one long note.
    expect(held.events.length).toBeLessThan(plain.length);
    const total = (evs: NoteEvent[]) => evs.reduce((n, e) => n + e.dur, 0);
    expect(total(held.events)).toBeGreaterThan(total(plain) - 0.5);
    const [a, b] = ctx.slots;
    const longest = held.events.filter((e) => e.start < b.start - 1e-6 && e.start + e.dur > b.start + 1e-6);
    expect(longest.length).toBeGreaterThan(0);
    // Only tones the next chord has: nothing rings over the chord it doesn't belong to.
    const pcsOf = (chord: { root: number; intervals: number[] }) => new Set(chord.intervals.map((i) => (chord.root + i) % 12));
    for (const e of longest) {
      expect(pcsOf(a.chord).has(e.note % 12)).toBe(true);
      expect(pcsOf(b.chord).has(e.note % 12) || b.voicing !== undefined).toBe(true);
    }
    // The memory is the one the plain pad would have left: the next bar is voice-led from the same voicing.
    expect(held.nextMemory).toEqual(realizeRole("pad", ctx).nextMemory);
  });

  it("plays its groove when there is no change to hold through", () => {
    const ctx = { ...ctxs.find((c) => c.slots.length === 1)!, comping: true };
    const got = realizeRole("pad", ctx, undefined, { action: "sustain", plan: stubPlan(ctx) });
    expect(got.played).toBe("keep");
    expect(got.events).toEqual(realizeRole("pad", { ...ctx, comping: undefined }).events);
  });

  it("lets go early of the notes in the register the player is in, and of no others", () => {
    const ctx = { ...ctxs.find((c) => c.slots.length === 1)!, comping: true };
    const plan = { ...stubPlan(ctx), playerRegister: [70, 79] as [number, number] };
    const plain = realizeRole("pad", ctx).events;
    const got = realizeRole("pad", ctx, undefined, { action: "release", plan });
    expect(got.played).toBe("release");
    expect(got.events.length).toBe(plain.length);
    for (let i = 0; i < plain.length; i++) {
      const inRegister = plain[i].note >= 68 && plain[i].note <= 81;
      if (inRegister && plain[i].dur > 0.75) expect(got.events[i].dur).toBeCloseTo(plain[i].dur - 0.5, 6);
      else expect(got.events[i].dur).toBeCloseTo(plain[i].dur, 6);
      expect(got.events[i].start).toBe(plain[i].start);
      expect(got.events[i].note).toBe(plain[i].note);
    }
    expect(got.nextMemory).toEqual(realizeRole("pad", ctx).nextMemory);
  });

  it("asks to release only when the player has been in a register: three or more notes in the last two bars", () => {
    const ctx = ctxs.find((c) => c.bar >= 8)!;
    const e = new Ensemble({ policies: COMPING_POLICIES });
    const obs = (bar: number, notes: number[]) => notes.map((n, i) => ({ id: `o${bar}.${i}`, onset: bar * BPB + i * 0.5, available: bar * BPB + i * 0.5, note: n, vel: 90, dur: 0.3 }));
    const heard = (observations: ReturnType<typeof obs>) => COMPING_POLICIES.pad!(e.snapshot(ctx, { comping: true, cutoff: ctx.bar * BPB - 1, observations }), {})!;
    expect(heard([]).register).toBeUndefined();
    expect(heard(obs(ctx.bar - 1, [70, 72])).register).toBeUndefined();
    expect(heard(obs(ctx.bar - 1, [70, 72, 77])).register).toEqual([70, 77]);
    // Too far back to be where the player is now.
    expect(heard(obs(ctx.bar - 5, [70, 72, 77])).register).toBeUndefined();
    expect(heard(obs(ctx.bar - 1, [70, 72, 77])).alternatives).toEqual(["clear", "release", "sustain"]);
  });

  it("plays the release in a song when the player is up in its register, and not when nobody plays", () => {
    const withPlayer = (play: boolean) => {
      const engine = engineFor({ ...spec, steps: {} }, { musicians: { version: COMPING_VERSION } });
      const tracker = new NoteTracker();
      engine.listenTo(tracker);
      const out: BarPlan[] = [];
      for (let b = 0; b < 24; b++) {
        const plan = engine.nextBar()!;
        out.push(plan);
        if (play && plan.bar >= 4) for (const [i, n] of [72, 74, 76, 77].entries()) (tracker.noteOn(plan.bar * BPB + i, n, 90), tracker.noteOff(plan.bar * BPB + i + 0.4, n));
      }
      return out;
    };
    expect(withPlayer(false).some((p) => p.commit?.plan.playerRegister)).toBe(false);
    const heard = withPlayer(true);
    const released = heard.filter((p) => p.commit?.played.pad === "release");
    expect(released.length).toBeGreaterThan(0);
    // The lowest and highest note the player has sounded in the last two bars, as far as the bar could hear.
    for (const p of released) {
      const [low, high] = p.commit!.plan.playerRegister!;
      expect(low).toBe(72);
      expect([76, 77]).toContain(high);
    }
  });

  it("clears a window the drummer reserved, like the other compers", () => {
    const ctx = { ...ctxs.find((c) => c.slots.length === 1)!, comping: true };
    const plan = { ...stubPlan(ctx), reply: { role: "drums" as Part, from: 3, to: 4 } };
    const got = realizeRole("pad", ctx, undefined, { action: "clear", plan });
    expect(got.played).toBe("clear");
    expect(got.events.filter((e) => e.start >= 2.95 && e.start < 4)).toEqual([]);
    expect(got.events.filter((e) => e.start + e.dur > 3.1 && e.start < 3)).toEqual([]);
    // Before version 4 a pad plays through it.
    expect(realizeRole("pad", { ...ctx, comping: undefined }, undefined, { action: "clear", plan }).events).toEqual(realizeRole("pad", { ...ctx, comping: undefined }).events);
  });
});

function stubPlan(ctx: BarContext): EnsemblePlan {
  return { id: `${ctx.bar}.0`, bar: ctx.bar, revision: 0, slots: [], active: [...ctx.parts], heard: [...ctx.parts], actions: {} };
}

describe("the percussion", () => {
  const spec: SongSpec = { name: "perc", genre: "funk", seed: 3, lineup: ["drums", "bass", "chords", "percussion"] };
  const level3 = contexts(spec, 60).filter((c) => c.kind === "play" && c.level === 3 && c.parts.includes("percussion"));
  const accents = (evs: NoteEvent[]) => evs.filter((e) => e.vel >= ACCENT_VEL);

  it("keeps the subdivision and leaves out the accents the kit already plays", () => {
    expect(level3.length).toBeGreaterThan(0);
    let thinned = 0;
    for (const ctx of level3) {
      const e = new Ensemble({ policies: COMPING_POLICIES });
      const snap = e.snapshot(ctx, { comping: true });
      const draft = e.settle(ctx, snap, e.propose(snap));
      const before = realizeRole("percussion", ctx).events;
      const now = draft.events.percussion!;
      // The same strokes in the same places, never one fewer, whatever was left out.
      expect(now.map((n) => [n.start, n.note])).toEqual(before.map((n) => [n.start, n.note]));
      for (const a of accents(now)) expect(draft.plan.accents?.some((k) => Math.abs(k - a.start) < 0.06)).toBeFalsy();
      if (draft.played.percussion === "thin") {
        thinned++;
        expect(draft.plan.actions.percussion).toBe("thin");
        expect(accents(before).length).toBeGreaterThan(accents(now).length);
        for (const k of draft.plan.accents ?? []) expect(accents(now).some((a) => Math.abs(a.start - k) < 0.06)).toBe(false);
      }
    }
    expect(thinned).toBeGreaterThan(0);
  });

  it("plays its accents when the kit has none there", () => {
    const ctx = level3.find((c) => c.stingers.length === 0)!;
    const e = new Ensemble({ policies: COMPING_POLICIES });
    const snap = e.snapshot(ctx, { comping: true });
    const draft = e.settle(ctx, snap, e.propose(snap));
    const tambourine = draft.events.percussion!.filter((n) => n.note === PERC.tambourine);
    expect(tambourine.length).toBeGreaterThan(0);
    // Version 3 plays every accent the pattern has.
    const v3 = realizeRole("percussion", ctx).events;
    expect(accents(v3).length).toBeGreaterThan(0);
  });

  it("drops its accents under a declared fill, whatever the kit plays there", () => {
    const ctx = { ...level3[0], stingers: ["fill" as const] };
    const e = new Ensemble({ policies: COMPING_POLICIES });
    const snap = e.snapshot(ctx, { comping: true });
    const draft = e.settle(ctx, snap, e.propose(snap));
    const fill = draft.plan.fill!;
    expect(fill).toBeDefined();
    expect(fill.to).toBe(BPB);
    expect(draft.plan.reply).toBeUndefined();
    const plain = realizeRole("percussion", ctx).events;
    // The premise: the pattern accents inside the fill.
    expect(accents(plain).some((a) => a.start >= fill.from - 1e-6 && a.start < fill.to)).toBe(true);
    expect(accents(draft.events.percussion!).filter((a) => a.start >= fill.from - 1e-6 && a.start < fill.to)).toEqual([]);
    expect(draft.played.percussion).toBe("thin");
    // Outside the fill, an accent the kit isn't on is left alone.
    const outside = (evs: NoteEvent[]) => accents(evs).filter((a) => a.start < fill.from - 1e-6 && !draft.plan.accents?.some((k) => Math.abs(k - a.start) < 0.06));
    expect(outside(draft.events.percussion!).map((a) => a.start)).toEqual(outside(plain).map((a) => a.start));
  });

  it("drops its accents under the drummer's catch", () => {
    const ctx = { ...level3[0], comping: true };
    const plan = { ...stubPlan(ctx), actions: { drums: "catch" as const }, reply: { role: "drums" as Part, from: 3, to: 4 } };
    const got = realizeRole("percussion", ctx, undefined, { action: "thin", plan: { ...plan, accents: [] } });
    const plain = realizeRole("percussion", ctx).events;
    expect(accents(plain).some((a) => a.start >= 2.95 && a.start < 4)).toBe(true);
    expect(accents(got.events).filter((a) => a.start >= 2.95 && a.start < 4)).toEqual([]);
    expect(got.played).toBe("thin");
    expect(got.events.length).toBe(plain.length);
  });

  it("agrees with the kit only once the kit has settled: it is thinned when the drums lead the bar, even if the percussion claimed the foreground", () => {
    const ctx = level3.find((c) => c.stingers.length === 0)!;
    const e = new Ensemble({ policies: COMPING_POLICIES });
    const snap = e.snapshot(ctx, { comping: true });
    const given = {
      percussion: { role: "percussion", bar: ctx.bar, revision: 0, action: "keep", alternative: "thin", reply: { from: 3, to: 4, recurring: 2 } },
    } as unknown as Record<Part, RoleIntention | null>;
    const draft = e.settle(ctx, snap, e.propose(snap, { given }));
    // The percussion is the one with the foreground and is realized right after the kit: it still sees the kit's accents.
    expect(draft.plan.reply?.role).toBe("percussion");
    expect(draft.plan.accents?.length).toBeGreaterThan(0);
    expect(draft.plan.actions.percussion).toBe("thin");
  });
});

describe("the harmony, with every pitched role voting", () => {
  const span = (start: number, dur: number, chord: string): SlotSpan => ({ start, dur, chord });
  const choice = (slot: number, kind: HarmonyChoice["kind"], chord: string): HarmonyChoice => ({ slot, kind, chord, reason: "", evidence: ["n1"] });
  const intention = (role: Part, harmony?: HarmonyChoice[]) => ({ role, harmony }) as unknown as RoleIntention;
  const DOM = [span(0, 4, "G7")];
  const snap = (over: Partial<Record<keyof Snapshot, unknown>> = {}) => {
    const base = { bar: 9, slots: DOM, referenceSlots: DOM, next: "Cmaj7", active: ["drums", "bass", "chords", "guitar", "pad"], substitutions: ["tritone"], live: false, harmony: true, comping: true, ...over };
    // Everyone in the bar is heard unless a test says who isn't.
    return { heard: base.active, ...base } as unknown as Snapshot;
  };
  const vote = (...roles: Part[]) => Object.fromEntries(roles.map((r) => [r, intention(r, [choice(0, "tritone", "Db7")])]));

  it("takes a tritone substitute only when the bass, the keys, the guitar and the pad all propose it", () => {
    expect(settleHarmony(snap(), vote("bass", "chords", "guitar", "pad"), null).slots[0].chord).toBe("Db7");
    for (const missing of ["bass", "chords", "guitar", "pad"] as Part[]) {
      const roles = (["bass", "chords", "guitar", "pad"] as Part[]).filter((r) => r !== missing);
      expect(settleHarmony(snap(), vote(...roles), null).slots[0].chord, `without ${missing}`).toBe("G7");
    }
  });

  it("asks only the pitched roles that are in the bar", () => {
    expect(settleHarmony(snap({ active: ["drums", "bass", "chords", "guitar"] }), vote("bass", "chords", "guitar"), null).slots[0].chord).toBe("Db7");
    // The percussion and the drums are never asked.
    expect(settleHarmony(snap(), { ...vote("bass", "chords", "guitar", "pad"), percussion: intention("percussion", [choice(0, "colour", "G7b9")]) }, null).slots[0].chord).toBe("Db7");
  });

  it("colours when they agree on it, and keeps the written chord when the guitar proposes another", () => {
    const colour = (role: Part) => [role, intention(role, [choice(0, "colour", "G7b9")])] as const;
    expect(settleHarmony(snap(), Object.fromEntries(["bass", "chords", "guitar", "pad"].map((r) => colour(r as Part))), null).slots[0].chord).toBe("G7b9");
    const split = { ...Object.fromEntries(["bass", "chords", "pad"].map((r) => colour(r as Part))), guitar: intention("guitar", [choice(0, "tritone", "Db7")]) };
    expect(settleHarmony(snap(), split, null).slots[0].chord).toBe("G7");
  });

  it("is what the version before does: the guitar and the pad are not asked", () => {
    expect(settleHarmony(snap({ comping: false }), vote("bass", "chords"), null).slots[0].chord).toBe("Db7");
  });

  it("has every pitched role take the substitute in a song: the bass its root, the keys, the guitar and the pad its notes, none the written G", () => {
    // A voiced D flat 7 before the C, pass after pass; the jazz pack permits a tritone, and the player has allowed it.
    const chart = loadChart({
      version: "0.2", title: "Cadence", bpm: 120, time_sig: "4/4", key: "C major", genre: "jazz", phrase_bars: 4,
      sections: [{ name: "A", bars: 4, chords: ["Dm7", "G7", "Cmaj7", "Cmaj7"] }], form: ["A"],
    } as ChartJSON);
    const jam = (version: number) => {
      const engine = new Engine(chart, { seed: 5, genre: getGenre("jazz"), config: { loop: true }, countIn: 0, band: defaultBand(["drums", "bass", "chords", "guitar", "pad"]), musicians: { version } });
      engine.setSubstitutions(true);
      const tracker = new NoteTracker();
      engine.listenTo(tracker);
      const plans: BarPlan[] = [];
      for (let b = 0; b < 18; b++) {
        const plan = engine.nextBar()!;
        plans.push(plan);
        if (plan.bar % 4 === 1) for (const [i, n] of [61, 65, 68, 71].entries()) (tracker.noteOn(plan.bar * BPB + i * 0.01, n, 90), tracker.noteOff(plan.bar * BPB + i * 0.01 + 2, n));
        if (plan.bar % 4 === 2) (tracker.noteOn(plan.bar * BPB, 60, 90), tracker.noteOff(plan.bar * BPB + 2, 60));
      }
      return plans;
    };
    const plans = jam(COMPING_VERSION);
    const sub = plans.filter((p) => p.slots?.[0]?.chord === "Db7");
    expect(sub.map((p) => p.bar)).toEqual([9, 13, 17]);
    for (const p of sub) {
      const bass = part(p, "bass").sort((x, y) => x.start - y.start);
      expect(bass[0].note % 12).toBe(1);
      for (const role of ["chords", "guitar", "pad"] as const) {
        const pcs = new Set(part(p, role).filter((e) => e.start < 3).map((e) => e.note % 12));
        expect(pcs.size, `${role} bar ${p.bar}`).toBeGreaterThan(0);
        // Not the dominant it was written as: G7's third is B and its root G, neither is Db7's.
        expect(pcs.has(7), `${role} plays no G in bar ${p.bar}`).toBe(false);
        expect(pcs.has(11) || pcs.has(5) || pcs.has(1) || pcs.has(10), `${role} bar ${p.bar} plays Db7's notes`).toBe(true);
      }
      expect(p.commit!.plan.reason).toContain("Band took G7 as D♭7");
    }
    // A version before the guitar and the pad were asked takes the same substitute: they follow the vote of the bass and the keys.
    expect(jam(HARMONY_VERSION).filter((p) => p.slots?.[0]?.chord === "Db7").map((p) => p.bar)).toEqual([9, 13, 17]);
  });
});

describe("what the bar says it did", () => {
  it("has the bass say align while its notes say keep: a recap reads what was played, not what was planned", () => {
    const plans = play("funk", KEYS_GUITAR, COMPING_VERSION, 1, 40);
    const aligned = plans.filter((p) => p.commit?.plan.actions.bass === "align");
    expect(aligned.length).toBeGreaterThan(0);
    // Kick and bass share the grid, so there is never a slip to close: the plan asked, the notes didn't change.
    for (const p of aligned) expect(p.commit!.played.bass).toBe("keep");
  });

  it("records the plan's roles in the order of the lineup", () => {
    for (const p of play("funk", ["drums", "bass", "chords", "guitar", "pad", "percussion"], COMPING_VERSION, 2, 30)) {
      const order = ["drums", "bass", "chords", "guitar", "pad", "percussion"];
      const index = (r: string) => order.indexOf(r);
      expect(Object.keys(p.commit!.plan.actions).map(index)).toEqual([...Object.keys(p.commit!.plan.actions).map(index)].sort((a, b) => a - b));
      expect(Object.keys(p.commit!.played).map(index)).toEqual([...Object.keys(p.commit!.played).map(index)].sort((a, b) => a - b));
    }
  });
});
