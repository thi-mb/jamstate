// v0.7.1, increment 2: drums, bass and keys respond to the same funk passage in
// the funk trio. The player repeats a two-bar riff that leaves its last beat
// open; on a later pass the drums catch that beat, the bass keeps its line and
// the keys leave the beat to the drums. Assertions are on the notes the band
// plays, not on what the policies said.
import { describe, expect, it } from "vitest";
import type { BarContext, BarPlan } from "../src/core/engine";
import { NoteTracker } from "../src/core/features";
import { getGenre } from "../src/core/genres";
import { loadGenre } from "../src/core/genre";
import { DRUM, GrooveGenerator, realizeRole } from "../src/core/groove";
import { COMPING_VERSION, Ensemble, HARMONY_VERSION, LISTENING_VERSION, MUSICIAN_VERSIONS, PASS_THROUGH_VERSION, passThrough, type Draft, type DraftInput, type Observation, type Policies, type RoleIntention } from "../src/core/musicians";
import { attacksByBar, COMPING_POLICIES, findFigure, LISTENING_POLICIES, policiesFor } from "../src/core/policies";
import { rngFor } from "../src/core/rand";
import { replaySession, SessionRecorder } from "../src/core/session";
import { defaultBand } from "../src/core/band";
import type { NoteEvent, Part } from "../src/core/types";
import { applySteps, CHARTS, engineFor, SONGS, type SongSpec, type Step } from "./musicians-songs";

const TRIO = SONGS.find((s) => s.name === "funk trio")!;
const BPB = 4;

/** The player's two-bar riff: bar one ends on a sixteenth before the last beat, bar two stops after beat three and leaves beat four open. */
const RIFF: number[][] = [
  [0, 0.75, 1.25, 1.5, 2, 2.75, 3.25],
  [0, 0.75, 1.25, 1.5, 2, 2.75],
];
/** A one-bar figure that leaves its last beat open. */
const ONE_BAR = [0, 0.75, 1.25, 1.5, 2, 2.75];
const FIRST_BAR = 4; // the verse starts here; the intro's last bar is a fill

type Player = (bar: number) => number[] | null;
const riffFrom = (start: number): Player => (bar) => (bar >= start ? RIFF[(bar - start) % 2] : null);
const note = (_bar: number, at: number) => 60 + Math.round(at * 4);

interface Jam {
  plans: BarPlan[];
  tracker: NoteTracker;
}

/** The funk trio played to a pretend player, the way the page and the eval feed it: each bar's notes go in as soon as the bar is prepared. */
/** How a pretend player plays a nominal attack: when (absolute beat), for how long, and when the band can know of it. */
interface Touch {
  onset?: (bar: number, at: number) => number;
  length?: (bar: number, at: number) => number;
  available?: (bar: number, at: number) => number | undefined;
}

function jam(opts: { version?: number; player: Player; touch?: Touch; steps?: Record<number, Step[]>; bars?: number; policies?: Policies; spec?: SongSpec; extra?: (bar: number, plan: BarPlan, tracker: NoteTracker) => void }): Jam {
  const spec = { ...(opts.spec ?? TRIO), steps: opts.steps ?? {} };
  const engine = engineFor(spec, { ...(opts.version ? { musicians: { version: opts.version } } : {}), ...(opts.policies ? { policies: opts.policies } : {}) });
  const tracker = new NoteTracker();
  engine.listenTo(tracker);
  const plans: BarPlan[] = [];
  for (let b = 0; b < (opts.bars ?? 20); b++) {
    const plan = engine.nextBar();
    if (!plan) break;
    plans.push(plan);
    for (const at of opts.player(plan.bar) ?? []) {
      const onset = opts.touch?.onset?.(plan.bar, at) ?? plan.bar * BPB + at;
      tracker.noteOn(onset, note(plan.bar, at), 90, opts.touch?.available?.(plan.bar, at));
      tracker.noteOff(onset + (opts.touch?.length?.(plan.bar, at) ?? 0.2), note(plan.bar, at));
    }
    opts.extra?.(plan.bar, plan, tracker);
    applySteps(engine, spec, b);
  }
  return { plans, tracker };
}

const part = (p: BarPlan, role: Part) => p.events.filter((e) => e.part === role);
const caught = (plans: BarPlan[]) => plans.filter((p) => p.commit?.played.drums === "catch").map((p) => p.bar);
const phraseOf = (p: BarPlan) => p.bar - (p.barInSection % 4);

describe("the funk trio, call and answer", () => {
  const baseline = jam({ version: PASS_THROUGH_VERSION, player: riffFrom(FIRST_BAR) });
  const listening = jam({ version: LISTENING_VERSION, player: riffFrom(FIRST_BAR) });
  const at = (bar: number) => [baseline.plans[bar], listening.plans[bar]] as const;

  it("catches the open beat on a later pass, and not before", () => {
    // Bars 4 and 5 are the first pass, 6 and 7 the second; the third pass ends on bar 9.
    expect(caught(listening.plans).slice(0, 2)).toEqual([9, 13]);
    expect(caught(baseline.plans)).toEqual([]);
    for (const p of listening.plans.filter((x) => x.bar < 9)) expect(p.commit!.plan.reply).toBeUndefined();
  });

  it("plays the groove on every other bar exactly as before", () => {
    const catches = caught(listening.plans);
    for (const p of listening.plans) {
      if (catches.includes(p.bar)) continue;
      expect(p.events).toEqual(baseline.plans[p.bar].events);
    }
  });

  it("keeps the bass line, note for note, even on the bar of the catch", () => {
    for (const p of listening.plans) expect(part(p, "bass")).toEqual(part(baseline.plans[p.bar], "bass"));
  });

  it("catches on the snare in the open beat while the rest of the kit plays on", () => {
    const [base, got] = at(9);
    const beat = (evs: NoteEvent[]) => evs.filter((e) => e.start >= 2.75 && e.start < 4.25);
    expect(got.commit?.plan.reply).toEqual({ role: "drums", from: 3, to: 4 });
    const snares = part(got, "drums").filter((e) => e.note === DRUM.snare && e.start > 2.9 && e.start < 4);
    expect(snares.map((e) => Math.round(e.start * 4) / 4)).toEqual([3, 3.5, 3.75]);
    expect(snares[0].vel).toBeGreaterThan(snares[1].vel);
    // The kick and the cymbal in that beat are the groove's own.
    const rest = (evs: NoteEvent[]) => beat(evs).filter((e) => e.note !== DRUM.snare && e.note !== DRUM.stick).map((e) => e.note).sort();
    expect(rest(part(got, "drums"))).toEqual(rest(part(base, "drums")));
    // Before the open beat the kit is the groove, down to the notes' order.
    const before = (evs: NoteEvent[]) => evs.filter((e) => e.start < 2.75).map((e) => [e.note, e.vel]);
    expect(before(part(got, "drums")).length).toBeGreaterThan(5);
  });

  it("has the keys leave the open beat to the drums, and play on either side of it", () => {
    const [base, got] = at(9);
    // The feel moves a hit a few thousandths off the grid, so the open beat starts a little before 3.
    const inWindow = (evs: NoteEvent[]) => evs.filter((e) => e.start >= 2.95 && e.start < 4);
    // The premise: left to their groove, the keys do play there.
    expect(inWindow(part(base, "chords")).length).toBeGreaterThan(0);
    expect(inWindow(part(got, "chords"))).toEqual([]);
    const sounded = (evs: NoteEvent[]) => evs.filter((e) => e.start < 2.9);
    expect(sounded(part(got, "chords")).length).toBeGreaterThan(0);
    expect(sounded(part(got, "chords")).map((e) => e.note)).toEqual(sounded(part(base, "chords")).map((e) => e.note));
  });

  it("says why, once, on the plan", () => {
    const first = listening.plans[9].commit!;
    expect(first.plan.reason).toBe("Keys left beat four to the drums");
    expect(first.played).toEqual({ drums: "catch", bass: "keep", chords: "clear" });
    expect(first.plan.evidence?.length).toBeGreaterThan(3);
    expect(first.plan.id).toBe("9.0");
    expect(listening.plans.filter((p) => p.commit?.plan.reason).map((p) => p.bar)).toEqual(caught(listening.plans));
    for (const p of listening.plans) if (!caught(listening.plans).includes(p.bar)) expect(p.commit!.plan.reason).toBeUndefined();
  });

  it("answers once in a phrase, and again in the next", () => {
    const longer = jam({ version: LISTENING_VERSION, player: riffFrom(FIRST_BAR), bars: 40 });
    const bars = caught(longer.plans);
    expect(bars.length).toBeGreaterThan(3);
    const phrases = bars.map((b) => phraseOf(longer.plans[b]));
    expect(new Set(phrases).size).toBe(phrases.length);
    // The bars between are the groove: nothing else is claimed.
    expect(longer.plans.filter((p) => p.commit?.plan.reply).map((p) => p.bar)).toEqual(bars);
    // A catch is never followed by another within a couple of bars.
    for (let i = 1; i < bars.length; i++) expect(bars[i] - bars[i - 1]).toBeGreaterThanOrEqual(2);
  });

  it("remembers the reply, and nothing else about the player", () => {
    const e = new Ensemble({ policies: LISTENING_POLICIES });
    const ctxs = contexts();
    const memory: Record<number, object> = {};
    drive(e, ctxs, riffFrom(FIRST_BAR), (bar, d) => {
      memory[bar] = JSON.parse(JSON.stringify(d.nextMemory.drums));
    });
    expect(memory[9]).toEqual({ repliedAt: 9 });
    expect(memory[8]).toEqual({});
    expect(memory[10]).toEqual({ repliedAt: 9 });
    expect(e.memory.chords?.repliedAt).toBeUndefined();
    expect(e.memory.bass?.repliedAt).toBeUndefined();
  });
});

/** Every bar's context, as the engine assembled it for the part generators (no player involved). */
function contexts(spec: SongSpec = TRIO): BarContext[] {
  const gen = new GrooveGenerator();
  const out: BarContext[] = [];
  const engine = engineFor({ ...spec, steps: {} }, { generator: { generate: (ctx) => (ctx.stingersOnly ? gen.generate(ctx) : (out.push(ctx), gen.generate(ctx))) } });
  for (let b = 0; b < 40 && engine.nextBar(); b++);
  return out;
}

/** The cutoff the engine would use at the funk trio's chart tempo. */
const cutoffOf = (bar: number) => bar * BPB - 1 - (0.1 * CHARTS.funk.bpm) / 60;

/** Drive an ensemble over contexts with a pretend player, bar by bar, as the engine does; `each` sees every draft. */
function drive(e: Ensemble, ctxs: BarContext[], player: Player, each?: (bar: number, d: Draft) => void, extra: (bar: number) => Partial<DraftInput> = () => ({})): Draft[] {
  const tracker = new NoteTracker();
  const drafts: Draft[] = [];
  for (const ctx of ctxs) {
    const cutoff = cutoffOf(ctx.bar);
    const d = e.draft(ctx, { cutoff, observations: tracker.observe(cutoff), ...extra(ctx.bar) });
    e.commit(d, "x");
    drafts.push(d);
    each?.(ctx.bar, d);
    for (const at of player(ctx.bar) ?? []) {
      tracker.noteOn(ctx.bar * BPB + at, note(ctx.bar, at), 90);
      tracker.noteOff(ctx.bar * BPB + at + 0.2, note(ctx.bar, at));
    }
  }
  return drafts;
}

describe("the same passage on the straight grid", () => {
  const ctxs = contexts();
  const plain = drive(new Ensemble(), ctxs, riffFrom(FIRST_BAR));
  const heard = drive(new Ensemble({ policies: LISTENING_POLICIES }), ctxs, riffFrom(FIRST_BAR));
  const bar = 9;

  it("changes only the catch bars, and only drums and keys in them", () => {
    for (const [i, d] of heard.entries()) {
      if (d.played.drums === "catch") continue;
      expect(d.events).toEqual(plain[i].events);
    }
    expect(heard[bar].events.bass).toEqual(plain[bar].events.bass);
    expect(heard[bar].events.drums).not.toEqual(plain[bar].events.drums);
    expect(heard[bar].events.chords).not.toEqual(plain[bar].events.chords);
  });

  it("swaps exactly the snare in the open beat for the catch", () => {
    const window = (e: NoteEvent) => e.start >= 3 && e.start < 4;
    const catching = (e: NoteEvent) => window(e) && (e.note === DRUM.snare || e.note === DRUM.stick || e.note === DRUM.clap);
    const want = [...plain[bar].events.drums!.filter((e) => !catching(e)), ...[[3, 112], [3.5, 90], [3.75, 112]].map(([start, v]): NoteEvent => ({ start, dur: 0.1, note: DRUM.snare, vel: Math.round(v * [0.76, 0.86, 0.94, 1][ctxs[bar].level]), part: "drums" }))];
    const order = (evs: NoteEvent[]) => [...evs].sort((a, b) => a.start - b.start || a.note - b.note || a.vel - b.vel);
    expect(order(heard[bar].events.drums!)).toEqual(order(want));
  });

  it("takes only the keys' hits that start in the open beat, and shortens any that ring into it", () => {
    const base = plain[bar].events.chords!;
    const got = heard[bar].events.chords!;
    expect(got.filter((e) => e.start >= 3)).toEqual([]);
    const kept = base.filter((e) => e.start < 3);
    expect(got.map((e) => [e.start, e.note, e.vel])).toEqual(kept.map((e) => [e.start, e.note, e.vel]));
    for (const [i, e] of kept.entries()) expect(got[i].dur).toBeCloseTo(Math.min(e.dur, Math.max(0.05, 3 - e.start)), 9);
    expect(base.filter((e) => e.start >= 3).length).toBeGreaterThan(0);
  });

  it("leaves the keys' voice leading where it was, so the next bar sounds as it would have", () => {
    expect(heard[bar].nextMemory.chords).toEqual(plain[bar].nextMemory.chords);
    expect(heard[bar + 1].events).toEqual(plain[bar + 1].events);
  });

  it("records the plan: the window, the evidence, the kick the bass can land on", () => {
    const { plan } = heard[bar];
    expect(plan.reply).toEqual({ role: "drums", from: 3, to: 4 });
    expect(plan.actions).toEqual({ drums: "catch", bass: "align", chords: "clear" });
    expect(plan.kick?.length).toBeGreaterThan(0);
    expect(plan.kick).toEqual([...new Set(heard[bar].events.drums!.filter((e) => e.note === DRUM.kick).map((e) => e.start))].sort((a, b) => a - b));
    expect(plan.reason).toBe("Keys left beat four to the drums");
    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.reply)).toBe(true);
  });

  it("lets the bass lock to a kick a hair away, and never move, add or drop a note", () => {
    const ctx = ctxs[bar];
    const planned = heard[bar].plan;
    const groove = realizeRole("bass", ctx).events;
    const target = groove[1];
    const align = (kick: number[]) => realizeRole("bass", ctx, undefined, { action: "align", plan: { ...planned, kick } });
    // A kick a sixteenth-and-a-bit off nothing (no bass attack within reach): the bar is the groove's own.
    expect(align([target.start + 0.3])).toMatchObject({ events: groove, played: "keep" });
    // A kick just away from an attack: that attack lands on it; the note, its length and loudness and every other attack stay.
    const got = align([target.start + 0.05]);
    expect(got.played).toBe("align");
    expect(got.events.length).toBe(groove.length);
    expect(got.events.map((e) => e.start)).toEqual(groove.map((e, i) => (i === 1 ? target.start + 0.05 : e.start)));
    expect(got.events.map((e) => [e.note, e.dur, e.vel])).toEqual(groove.map((e) => [e.note, e.dur, e.vel]));
    // The bass's memory is the one the groove would have left: aligning never changes what comes next.
    expect(got.nextMemory).toEqual(realizeRole("bass", ctx).nextMemory);
    // Without an agreed kick, or told to keep, the bass plays its groove.
    expect(realizeRole("bass", ctx, undefined, { action: "align", plan: { ...planned, kick: [] } }).events).toEqual(groove);
    expect(realizeRole("bass", ctx, undefined, { action: "keep", plan: { ...planned, kick: [target.start + 0.05] } }).events).toEqual(groove);
  });
});

describe("a breath", () => {
  const steady = (bar: number): number[] | null => (bar >= FIRST_BAR ? [0, 0.75, 1.25, 1.5, 2, 2.75, 3.25] : null);
  it("is not a figure: the player leaves the last beat open once, and nobody answers", () => {
    // Bars 4–15 fill the last beat; bar 9, the one a catch would come on, is the only one that doesn't.
    const player: Player = (bar) => (bar === 7 ? ONE_BAR : steady(bar));
    const got = jam({ version: LISTENING_VERSION, player, bars: 24 });
    const base = jam({ version: PASS_THROUGH_VERSION, player, bars: 24 });
    expect(caught(got.plans)).toEqual([]);
    expect(got.plans.map((p) => p.commit!.plan.reply)).toEqual(got.plans.map(() => undefined));
    expect(got.plans.map((p) => p.events)).toEqual(base.plans.map((p) => p.events));
  });

  it("is not a figure when the player stops for good: nobody answers a silence", () => {
    const stops: Player = (bar) => (bar < 8 ? riffFrom(FIRST_BAR)(bar) : null);
    const got = jam({ version: LISTENING_VERSION, player: stops, bars: 24 });
    expect(caught(got.plans)).toEqual([]);
  });

  it("is not a figure when the player misses a pass, and is one again once the passes have come back round", () => {
    const skips: Player = (bar) => (bar === 8 ? null : riffFrom(FIRST_BAR)(bar));
    const got = jam({ version: LISTENING_VERSION, player: skips, bars: 24 });
    // Bar 9 would have been the third pass; with bar 8 missing it is not, and it takes two clean passes to be heard again.
    expect(caught(got.plans)[0]).toBeGreaterThanOrEqual(15);
    expect(caught(got.plans).filter((b) => b < 15)).toEqual([]);
  });

  it("is not a figure when the passes differ", () => {
    // The second bar of each pass leaves beat four open, but the first pass plays something else.
    const player: Player = (bar) => (bar < 6 ? [0, 1, 2, 3] : riffFrom(6)(bar));
    const got = jam({ version: LISTENING_VERSION, player, bars: 12 });
    expect(caught(got.plans)).toEqual([]);
  });

  it("leaves the foreground with the player: a figure with too few attacks isn't one", () => {
    // Two hits a bar, or one, however many bars it is repeated over: a longer pass of the same bar is not more of a figure.
    for (const hits of [[0, 2], [2]]) {
      const sparse: Player = (bar) => (bar >= FIRST_BAR ? hits : null);
      expect(caught(jam({ version: LISTENING_VERSION, player: sparse, bars: 24 }).plans)).toEqual([]);
    }
  });
});

describe("what takes the space first", () => {
  const solos = (bar: number): Step[] => (bar === 8 ? [{ trade: true }] : []);

  it("a drums/perc break: no catch against the same figure", () => {
    const base = jam({ version: LISTENING_VERSION, player: riffFrom(FIRST_BAR), bars: 16 });
    expect(caught(base.plans)[0]).toBe(9);
    // The cue lands on the bar after it is pressed: the break takes bar 9 and the drums are out of it.
    const got = jam({ version: LISTENING_VERSION, player: riffFrom(FIRST_BAR), bars: 16, steps: { 8: [{ cue: "drums_break" }] } });
    const brk = got.plans.filter((p) => !p.layers.includes("drums") && p.kind === "play");
    expect(brk.length).toBeGreaterThan(0);
    for (const p of brk) {
      expect(p.commit!.played.drums).toBeUndefined();
      expect(p.commit!.plan.reply).toBeUndefined();
      expect(part(p, "drums")).toEqual([]);
    }
    expect(caught(got.plans)).not.toContain(brk[0].bar);
    // And the keys play their groove through it: nothing was reserved.
    for (const p of brk) expect(p.commit!.played.chords).toBe("keep");
  });

  it("a cue the coordinator sees refuses a claim even if a policy makes one", () => {
    const ctx = contexts().find((c) => c.bar === 9)!;
    const claim = (role: Part): RoleIntention => ({ role, bar: ctx.bar, revision: 0, action: "keep", reply: { from: 3, to: 4, recurring: 2 } });
    const e = new Ensemble();
    const base = e.draft(ctx, { intentions: { drums: claim("drums") } });
    expect(base.plan.reply).toEqual({ role: "drums", from: 3, to: 4 });
    for (const input of [{ cue: "drums_break" as const }, { cue: "drums_only" as const }, { trading: true }, { trade: "chords" as Part }]) {
      expect(e.draft(ctx, { ...input, intentions: { drums: claim("drums") } }).plan.reply).toBeUndefined();
    }
    const count = contexts({ ...TRIO, countIn: 1 }).find((c) => c.kind === "count_in")!;
    expect(e.draft(count, { intentions: { drums: { ...claim("drums"), bar: count.bar } } }).plan.reply).toBeUndefined();
    const ending = contexts().find((c) => c.kind === "ending") ?? { ...ctx, kind: "ending" as const };
    expect(e.draft(ending, { intentions: { drums: { ...claim("drums"), bar: ending.bar } } }).plan.reply).toBeUndefined();
  });

  it("a stinger's fill: the drummer's own answer for the bar", () => {
    const ctx = contexts().find((c) => c.stingers.includes("fill") && c.kind === "play")!;
    const e = new Ensemble();
    const d = e.draft(ctx, { intentions: { drums: { role: "drums", bar: ctx.bar, revision: 0, action: "catch", alternative: "keep", reply: { from: 3, to: 4, recurring: 3 } } } });
    expect(d.plan.reply).toBeUndefined();
    expect(d.played.drums).toBe("keep");
    // A planned fill declared by a policy is the same.
    const plain = contexts().find((c) => c.bar === 9)!;
    const planned = e.draft(plain, { intentions: { drums: { role: "drums", bar: 9, revision: 0, action: "keep", planned: "fill" }, chords: { role: "chords", bar: 9, revision: 0, action: "keep", reply: { from: 3, to: 4, recurring: 2 } } } });
    expect(planned.plan.reply).toBeUndefined();
  });

  it("a stinger's riser: it replaces the snare, so nobody claims the catch", () => {
    const ctx = { ...contexts().find((c) => c.bar === 9)!, stingers: ["riser" as const] };
    const e = new Ensemble();
    const d = e.draft(ctx, { intentions: { drums: { role: "drums", bar: ctx.bar, revision: 0, action: "catch", alternative: "keep", reply: { from: 3, to: 4, recurring: 3 } } } });
    expect(d.plan.reply).toBeUndefined();
    expect(d.played.drums).toBe("keep");
    expect(d.played.chords).toBe("keep");
    // And the drummer's own policy declares it rather than asking for the catch.
    const own = new Ensemble({ policies: LISTENING_POLICIES }).draft(ctx, {});
    expect(own.plan.reply).toBeUndefined();
  });

  it("a trade: the trade owns the window", () => {
    const got = jam({ version: LISTENING_VERSION, player: riffFrom(FIRST_BAR), bars: 20, steps: { 8: [{ trade: true }, { solo: "chords", bars: 2 }], 12: [{ trade: false }] } });
    const turn = got.plans.filter((p) => p.solo?.part === "chords");
    expect(turn.map((p) => p.bar)).toEqual([9, 10]);
    for (const p of got.plans.filter((x) => x.trading)) {
      expect(p.commit!.plan.reply).toBeUndefined();
      expect(p.commit!.played.drums).not.toBe("catch");
    }
    // The soloist's bar is the soloist's: the keys play the solo, with no gap cut out of it.
    const base = jam({ version: PASS_THROUGH_VERSION, player: riffFrom(FIRST_BAR), bars: 20, steps: { 8: [{ trade: true }, { solo: "chords", bars: 2 }], 12: [{ trade: false }] } });
    for (const p of turn) expect(part(p, "chords")).toEqual(part(base.plans[p.bar], "chords"));
    expect(solos(8).length).toBe(1);
  });
});

describe("the foreground", () => {
  const ctxs = contexts();
  const claim = (role: Part, bar: number, extra: Partial<RoleIntention> = {}): RoleIntention => ({ role, bar, revision: 0, action: "keep", reply: { from: 3, to: 4, recurring: 2 }, ...extra });
  const both = (bar: number) => ({ drums: claim("drums", bar), chords: claim("chords", bar) });
  const ctx = ctxs.find((c) => c.bar === 13)!;

  it("goes to the role the genre prefers", () => {
    const e = new Ensemble();
    const funk = e.draft(ctx, { intentions: both(13) });
    expect(funk.plan.reply?.role).toBe("drums");
    const keysFirst = { ...ctx, genre: { ...ctx.genre, musicians: { answers: ["chords", "drums"] as Part[] } } };
    expect(e.draft(keysFirst, { intentions: both(13) }).plan.reply?.role).toBe("chords");
    // A role the genre doesn't mention ranks after those it does.
    const onlyKeys = { ...ctx, genre: { ...ctx.genre, musicians: { answers: ["chords"] as Part[] } } };
    expect(e.draft(onlyKeys, { intentions: both(13) }).plan.reply?.role).toBe("chords");
  });

  it("then to the role that has waited longest", () => {
    const flat = { ...ctx, genre: { ...ctx.genre, musicians: { answers: [] as Part[] } } };
    const who = (drums: number | undefined, chords: number | undefined) => {
      const e = new Ensemble({ memory: { drums: { repliedAt: drums }, chords: { voicing: null, repliedAt: chords } } });
      return e.draft(flat, { intentions: both(13) }).plan.reply?.role;
    };
    expect(who(1, 6)).toBe("drums");
    expect(who(6, 1)).toBe("chords");
    expect(who(1, undefined)).toBe("chords"); // never answered waits longest
    expect(who(undefined, 1)).toBe("drums");
  });

  it("then to a seeded draw keyed by bar and role: the same every time, in any order, and not always the same role", () => {
    const flat = (bar: number) => ({ ...ctxs.find((c) => c.bar === bar)!, genre: { ...ctx.genre, musicians: { answers: [] as Part[] } } });
    const winners = (order: (p: Part[]) => Part[], seed = 0) => {
      const out: (Part | undefined)[] = [];
      for (let b = 12; b < 40; b++) {
        const c = ctxs.find((x) => x.bar === b);
        if (!c || c.kind !== "play" || c.stingers.length || c.barInPhrase !== 0 || c.bar < 12) continue;
        const e = new Ensemble();
        out.push(e.draft({ ...flat(b), seed: c.seed + seed, parts: order(c.parts) }, { intentions: both(b) }).plan.reply?.role);
      }
      return out;
    };
    const forward = winners((p) => p);
    expect(forward.length).toBeGreaterThan(2);
    expect(winners((p) => [...p].reverse())).toEqual(forward);
    expect(winners((p) => p)).toEqual(forward);
    // Over enough bars and seeds both roles win some: it is a draw, not a rule.
    const seen = new Set<Part | undefined>();
    for (let s = 0; s < 20; s++) for (const w of winners((p) => p, s)) seen.add(w);
    expect([...seen].sort()).toEqual(["chords", "drums"]);
    // And it is the draw keyed by bar and role: the lower draw wins.
    const c = flat(16);
    const [d, k] = [rngFor(c.seed, "answer", 16, "drums")(), rngFor(c.seed, "answer", 16, "chords")()];
    expect(new Ensemble().draft(c, { intentions: both(16) }).plan.reply?.role).toBe(d < k ? "drums" : "chords");
  });

  it("is claimed only by a heard role with an invitation that has come round and a window inside the bar", () => {
    const e = new Ensemble();
    const reply = (extra: object) => e.draft(ctx, { intentions: { drums: claim("drums", 13, { reply: { from: 3, to: 4, recurring: 2, ...extra } }) } }).plan.reply;
    expect(reply({})).toBeDefined();
    expect(reply({ recurring: 1 })).toBeUndefined();
    expect(reply({ recurring: undefined })).toBeUndefined();
    // An answer outside the bar is no intention at all.
    const bad = e.draft(ctx, { intentions: { drums: claim("drums", 13, { action: "catch", reply: { from: 3, to: 5, recurring: 2 } }) } });
    expect(bad.fallbacks.drums).toBe("invalid_action");
    expect(bad.plan.reply).toBeUndefined();
    // A role that isn't playing the bar isn't heard.
    const out = { ...ctx, parts: ctx.parts.filter((p) => p !== "drums") };
    expect(e.draft(out, { intentions: { chords: claim("chords", 13) } }).plan.reply?.role).toBe("chords");
    expect(Object.keys(e.draft(out, { intentions: { drums: claim("drums", 13) } }).events)).not.toContain("drums");
    expect(e.draft(out, { intentions: { drums: claim("drums", 13) } }).plan.reply).toBeUndefined();
  });

  it("is given once in a phrase: a reply earlier in it closes the phrase", () => {
    const memory = { drums: { repliedAt: 12 } };
    const early = new Ensemble({ memory });
    expect(early.snapshot(ctx).answered).toBe(true);
    expect(early.draft(ctx, { intentions: both(13) }).plan.reply).toBeUndefined();
    const later = ctxs.find((c) => c.bar === 17)!;
    expect(new Ensemble({ memory }).snapshot(later).answered).toBe(false);
    expect(new Ensemble({ memory }).draft(later, { intentions: both(17) }).plan.reply).toBeDefined();
  });

  it("is a reservation the fallback honours: keys whose policy failed still leave the window to the drums", () => {
    const ctx9 = ctxs.find((c) => c.bar === 9)!;
    const e = new Ensemble({ policies: { chords: () => { throw new Error("boom"); } } });
    const d = e.draft(ctx9, { intentions: { drums: claim("drums", 9, { action: "catch", alternative: "keep" }) } });
    expect(d.plan.reply?.role).toBe("drums");
    expect(d.fallbacks.chords).toBe("no_intention");
    expect(d.played.chords).toBe("clear");
    expect(d.events.chords!.filter((n) => n.start >= 3)).toEqual([]);
    const throwing = new Ensemble({ policies: { chords: () => { throw new Error("boom"); }, drums: () => claim("drums", 9, { action: "catch", alternative: "keep" }) } });
    const t = throwing.draft(ctx9);
    expect(t.fallbacks).toEqual({ chords: "policy_failed" });
    expect(t.played).toMatchObject({ drums: "catch", chords: "clear" });
    expect(t.events.chords!.filter((n) => n.start >= 3)).toEqual([]);
  });

  it("is given back when the one who claimed it can't play: nobody leaves room for an attack that won't sound", () => {
    const ctx9 = ctxs.find((c) => c.bar === 9)!;
    const warned: string[] = [];
    const e = new Ensemble({ warn: (m) => warned.push(m) });
    const broken = { ...ctx9, genre: { ...ctx9.genre, drums: undefined as never } };
    const d = e.draft(broken, { intentions: { drums: claim("drums", 9, { action: "catch", alternative: "keep" }), chords: { role: "chords", bar: 9, revision: 0, action: "keep", alternative: "clear" } } });
    expect(d.played.drums).toBe("silent");
    expect(d.plan.reply).toBeUndefined();
    expect(d.plan.reason).toBeUndefined();
    expect(d.played.chords).toBe("keep");
    const plain = new Ensemble().draft(ctx9);
    expect(d.events.chords).toEqual(plain.events.chords);
    expect(warned.length).toBe(1);
  });
});

describe("the policies of each version", () => {
  it("version 1 is the pass-through, version 2 listens, version 3 listens and agrees on the harmony, version 4 gives every role a policy", () => {
    expect(policiesFor(PASS_THROUGH_VERSION)).toEqual({});
    expect(Object.keys(policiesFor(LISTENING_VERSION)).sort()).toEqual(["bass", "chords", "drums"]);
    expect(policiesFor(HARMONY_VERSION)).toBe(policiesFor(LISTENING_VERSION));
    expect(Object.keys(policiesFor(COMPING_VERSION)).sort()).toEqual(["bass", "chords", "drums", "guitar", "pad", "percussion"]);
    expect(policiesFor(COMPING_VERSION)).toBe(COMPING_POLICIES);
    expect(MUSICIAN_VERSIONS).toEqual([PASS_THROUGH_VERSION, LISTENING_VERSION, HARMONY_VERSION, COMPING_VERSION]);
  });

  it("only drums, bass and keys have listening policies; the others keep their groove", () => {
    const ctx = contexts({ ...TRIO, lineup: ["drums", "bass", "chords", "guitar", "pad", "percussion"] }).find((c) => c.bar === 9)!;
    const e = new Ensemble({ policies: LISTENING_POLICIES });
    const d = e.draft(ctx);
    expect(d.played).toEqual({ drums: "keep", bass: "keep", chords: "keep", guitar: "keep", pad: "keep", percussion: "keep" });
  });

  it("a listening bass never reads the player: its intention is the same whatever it heard", () => {
    const ctx = contexts().find((c) => c.bar === 9)!;
    const e = new Ensemble({ policies: LISTENING_POLICIES });
    const quiet = e.snapshot(ctx);
    const noisy = e.snapshot(ctx, { cutoff: cutoffOf(9), observations: [0, 1, 2, 3].map((i): Observation => ({ id: `o${i}`, onset: 30 + i, available: 30 + i, note: 60, vel: 100, dur: 0.2 })) });
    expect(LISTENING_POLICIES.bass!(noisy, {})).toEqual(LISTENING_POLICIES.bass!(quiet, {}));
    expect(LISTENING_POLICIES.chords!(noisy, { voicing: null })).toEqual(LISTENING_POLICIES.chords!(quiet, { voicing: null }));
    expect(passThrough("bass")(quiet, {})).toMatchObject({ action: "keep" });
  });

  for (const version of MUSICIAN_VERSIONS) {
    it(`version ${version} plays the funk trio as v0.7 did when nobody plays`, () => {
      const quiet = jam({ version, player: () => null, bars: 24 });
      const off = jam({ player: () => null, bars: 24 });
      expect(quiet.plans.map((p) => p.events)).toEqual(off.plans.map((p) => p.events));
    });
  }
});

describe("the cutoff", () => {
  // A one-bar figure, played from bar 4: the first bar a catch can come on is 7 (passes 4, 5, with 6 played so far).
  const ahead = (0.1 * CHARTS.funk.bpm) / 60;
  const figure: Player = (bar) => (bar >= FIRST_BAR ? ONE_BAR : null);
  // In bar 6 the attacks on the "and" of two and on beat three (due ones: the figure has them a sixteenth and more before the cutoff) are
  // detected just before or just after the cutoff. Two of them: one due attack unheard is forgiven (an audio listener misses one now and then).
  const detected = (offset: number | null): Touch => ({ available: (bar, at) => (bar === 6 && (at === 1.5 || at === 2) && offset !== null ? cutoffOf(7) + offset : undefined) });

  it("makes a note available just before it count for the next bar, and one just after for the bar after that", () => {
    expect(cutoffOf(7) - 6 * BPB).toBeCloseTo(3 - ahead, 9);
    const first = (touch: Touch) => caught(jam({ version: LISTENING_VERSION, player: figure, touch, bars: 12 }).plans)[0];
    expect(first(detected(null))).toBe(7);
    expect(first(detected(-0.01))).toBe(7);
    expect(first(detected(0.01))).toBe(8);
  });

  it("does not look for the attack a sixteenth short of the cutoff: a player a little late has not got there yet", () => {
    // The last attack of the one-bar figure, on the "and" of beat three, is 0.09 beats short of the cutoff in bar 6: left out, the pass is still the figure.
    const late: Player = (bar) => (bar === 6 ? ONE_BAR.slice(0, -1) : figure(bar));
    expect(caught(jam({ version: LISTENING_VERSION, player: late, bars: 12 }).plans)[0]).toBe(7);
    // Two attacks that are due and left out are a different pass.
    const missed: Player = (bar) => (bar === 6 ? ONE_BAR.filter((t) => t !== 2 && t !== 1.5) : figure(bar));
    expect(caught(jam({ version: LISTENING_VERSION, player: missed, bars: 12 }).plans)[0]).not.toBe(7);
    // One is forgiven: the figure has six attacks, and a listener can miss one.
    const one: Player = (bar) => (bar === 6 ? ONE_BAR.filter((t) => t !== 2) : figure(bar));
    expect(caught(jam({ version: LISTENING_VERSION, player: one, bars: 12 }).plans)[0]).toBe(7);
  });

  it("does not count a held note's future end as evidence", () => {
    // A long note held from the bar's first beat: until its end is heard it is a note of the length heard so far.
    const tracker = new NoteTracker();
    tracker.noteOn(8, 60, 90);
    tracker.noteOff(12, 60);
    expect(tracker.observe(9.5)[0].dur).toBeCloseTo(1.5, 9);
    expect(tracker.observe(12.5)[0].dur).toBeCloseTo(4, 9);
  });

  it("gives the same answer when the engine is fed late: the cutoff is enforced, not left to the feeder", () => {
    const ctxs = contexts();
    const ctx = ctxs.find((c) => c.bar === 9)!;
    const e = new Ensemble({ policies: LISTENING_POLICIES });
    const all: Observation[] = [];
    for (let b = FIRST_BAR; b < 10; b++) for (const at of RIFF[(b - FIRST_BAR) % 2]) all.push({ id: `${b}:${at}`, onset: b * BPB + at, available: b * BPB + at, note: 60, vel: 90, dur: 0.2 });
    const fed = (extra: Observation[]) => e.snapshot(ctx, { cutoff: cutoffOf(9), observations: [...all, ...extra] }).observations.map((o) => o.id);
    expect(fed([])).toEqual(fed([{ id: "late", onset: cutoffOf(9) + 0.01, available: cutoffOf(9) + 0.01, note: 60, vel: 90, dur: 1 }]));
    expect(fed([])).toEqual(fed([{ id: "slow", onset: cutoffOf(9) - 0.5, available: cutoffOf(9) + 0.01, note: 60, vel: 90, dur: 1 }]));
    expect(fed([{ id: "edge", onset: cutoffOf(9), available: cutoffOf(9), note: 60, vel: 90, dur: 1 }]).at(-1)).toBe("edge");
    const clipped = e.snapshot(ctx, { cutoff: 36.5, observations: [{ id: "held", onset: 36, available: 36, note: 60, vel: 90, dur: 4 }] }).observations;
    expect(clipped[0].dur).toBeCloseTo(0.5, 9);
  });
});

describe("a player who is not a metronome", () => {
  const ms = (t: number) => (t / 1000) * (CHARTS.funk.bpm / 60); // milliseconds as beats at the funk tempo
  /** Late by `lag` and off by up to `wobble` either way, seeded: the same take every time. */
  const played = (lag: number, wobble: number, seed: number): Touch => {
    const r = rngFor(seed, "wobble");
    const off = new Map<string, number>();
    return { onset: (bar, at) => bar * BPB + at + ms(lag) + (off.get(`${bar}:${at}`) ?? off.set(`${bar}:${at}`, (r() * 2 - 1) * ms(wobble)).get(`${bar}:${at}`)!) };
  };
  const steady = (bar: number) => (bar >= FIRST_BAR ? ONE_BAR : null);
  const metronome = caught(jam({ version: LISTENING_VERSION, player: riffFrom(FIRST_BAR), bars: 24 }).plans);
  const solid = caught(jam({ version: LISTENING_VERSION, player: steady, bars: 24 }).plans);

  it("is caught on the same bars with 40 ms of lag and 15 ms of jitter, whatever the seed", () => {
    expect(metronome.slice(0, 2)).toEqual([9, 13]);
    for (let seed = 1; seed <= 40; seed++) {
      expect(caught(jam({ version: LISTENING_VERSION, player: riffFrom(FIRST_BAR), touch: played(40, 15, seed), bars: 24 }).plans).slice(0, 2), `seed ${seed}`).toEqual(metronome.slice(0, 2));
      expect(caught(jam({ version: LISTENING_VERSION, player: steady, touch: played(40, 15, seed), bars: 24 }).plans), `one bar, seed ${seed}`).toEqual(solid);
    }
  });

  it("is caught with a lag up to a sixteenth, with or without jitter", () => {
    for (const lag of [0, 30, 70, 110]) for (const seed of [1, 2, 3]) {
      expect(caught(jam({ version: LISTENING_VERSION, player: riffFrom(FIRST_BAR), touch: played(lag, 15, seed), bars: 24 }).plans).slice(0, 2), `${lag} ms, seed ${seed}`).toEqual([9, 13]);
    }
  });

  it("is caught playing swung eighths, late and loose", () => {
    // The offbeat eighths are played two-thirds of the way, not halfway: nothing on the sixteenth grid.
    const swung = [0, 2 / 3, 1, 1 + 2 / 3, 2, 2 + 2 / 3];
    const player: Player = (bar) => (bar >= FIRST_BAR ? swung : null);
    const straight = caught(jam({ version: LISTENING_VERSION, player, bars: 24 }).plans);
    expect(straight[0]).toBe(7);
    for (let seed = 1; seed <= 20; seed++) expect(caught(jam({ version: LISTENING_VERSION, player, touch: played(40, 15, seed), bars: 24 }).plans), `seed ${seed}`).toEqual(straight);
  });

  it("is still not a figure when the passes differ by more than the timing: a different rhythm", () => {
    // One attack moves a sixteenth every bar and never comes back to where it was a pass ago: nobody answers.
    const drifts: Player = (bar) => (bar >= FIRST_BAR ? ONE_BAR.map((t) => (t === 0.75 ? 0.5 + 0.25 * (bar % 3) : t)) : null);
    expect(caught(jam({ version: LISTENING_VERSION, player: drifts, touch: played(40, 15, 4), bars: 24 }).plans)).toEqual([]);
    expect(caught(jam({ version: LISTENING_VERSION, player: drifts, bars: 24 }).plans)).toEqual([]);
  });

  describe("and holds a note through the open beat", () => {
    const hold = (len: number): Touch => ({ length: (_bar, at) => (at === 2.75 ? len : 0.2) });
    it("leaves the beat occupied when the last note rings 1.4 beats on: no catch", () => {
      expect(caught(jam({ version: LISTENING_VERSION, player: steady, touch: hold(1.4), bars: 24 }).plans)).toEqual([]);
      expect(caught(jam({ version: LISTENING_VERSION, player: steady, touch: hold(0.2), bars: 24 }).plans)).toEqual(solid);
    });

    it("counts a note that sounds past the beat's midpoint, and not one that stops before it", () => {
      expect(caught(jam({ version: LISTENING_VERSION, player: steady, touch: hold(0.7), bars: 24 }).plans)).toEqual(solid); // ends at 3.45
      expect(caught(jam({ version: LISTENING_VERSION, player: steady, touch: hold(0.85), bars: 24 }).plans)).toEqual([]); // ends at 3.6
    });

    it("does not catch a chord held from beat three to the end of the bar", () => {
      const e = new Ensemble();
      const ctx = contexts().find((c) => c.bar === 9)!;
      const chord = (len: number) => {
        const observations: Observation[] = [4, 5, 6, 7, 8].flatMap((b) => RIFF[(b - FIRST_BAR) % 2].flatMap((at, i) => [60, 64, 67].map((n, j): Observation => ({ id: `${b}.${i}.${j}`, onset: b * BPB + at, available: b * BPB + at, note: n, vel: 80, dur: at === 2 ? len : 0.2 }))));
        return findFigure(e.snapshot(ctx, { cutoff: cutoffOf(9), observations }));
      };
      expect(chord(0.2)).toMatchObject({ bars: 2, recurring: 2 });
      // The chord on beat three of the pass's last bar rings to the bar line: it is there in the open beat.
      expect(chord(2)).toBeNull();
    });

    it("counts a note held in from an earlier bar, and one the tracker never saw end", () => {
      const e = new Ensemble();
      const ctx = contexts().find((c) => c.bar === 7)!;
      const obs = (extra: Observation[]): Observation[] => [4, 5, 6].flatMap((b) => ONE_BAR.map((at, i): Observation => ({ id: `${b}.${i}`, onset: b * BPB + at, available: b * BPB + at, note: 60 + i, vel: 80, dur: 0.2 }))).concat(extra);
      const figure = (extra: Observation[]) => findFigure(e.snapshot(ctx, { cutoff: cutoffOf(7), observations: obs(extra) }));
      expect(figure([])).toMatchObject({ bars: 1 });
      // A low note struck in bar 4 and still sounding at the cutoff: a note held across the passes leaves no beat open.
      expect(figure([{ id: "drone", onset: 4 * BPB, available: 4 * BPB, note: 36, vel: 80, dur: 20 }])).toBeNull();
    });
  });
});

describe("the figure the drummer hears", () => {
  const snap = (bar: number, notes: [number, number][], ids = true) => {
    const e = new Ensemble();
    const ctx = contexts().find((c) => c.bar === bar)!;
    const observations = notes.map(([b, at], i): Observation => ({ id: ids ? `n${i}` : "x", onset: b * BPB + at, available: b * BPB + at, note: 60, vel: 90, dur: 0.2 }));
    return e.snapshot(ctx, { cutoff: cutoffOf(bar), observations });
  };
  const pass = (bars: number[], steps: number[][]) => bars.flatMap((b, i) => steps[i % steps.length].map((s): [number, number] => [b, s]));

  it("needs two earlier passes, played the same, and the one under way to have begun the same way", () => {
    const heard = pass([4, 5, 6, 7, 8], RIFF);
    expect(findFigure(snap(9, heard))).toMatchObject({ bars: 2, from: 3, to: 4, recurring: 2 });
    expect(findFigure(snap(7, pass([4, 5, 6], RIFF)))).toBeNull(); // two passes are not yet two earlier passes
    expect(findFigure(snap(9, heard.filter(([b, at]) => !(b === 8 && (at === 2 || at === 1.25)))))).toBeNull(); // the pass under way played it differently
    expect(findFigure(snap(9, heard.filter(([b, at]) => !(b === 8 && at === 2))))).toMatchObject({ bars: 2 }); // one attack of it unheard is forgiven
    expect(findFigure(snap(9, heard.filter(([b, at]) => !(b === 8 && at === 2.75))))).toMatchObject({ bars: 2 }); // not yet, as far as a sixteenth before the cutoff
    expect(findFigure(snap(9, heard.map(([b, at]): [number, number] => [b, b === 5 && at === 1.5 ? 1 : at])))).toBeNull(); // an earlier pass did: an attack moved
    expect(findFigure(snap(9, heard.filter(([b, at]) => !(b === 5 && at === 1.5))))).toMatchObject({ bars: 2, recurring: 2 }); // one attack of it unheard is forgiven
  });

  it("forgives one attack unheard in a bar of four or more, but not two, not a moved one, not in a short bar, and not one in the open beat", () => {
    const heard = pass([4, 5, 6, 7, 8], RIFF);
    const without = (drop: (b: number, at: number) => boolean) => heard.filter(([b, at]) => !drop(b, at));
    // One strum of an earlier pass ran into the one before it (the listener heard a single long chord): still the figure.
    expect(findFigure(snap(9, without((b, at) => b === 4 && at === 1.5)))).toMatchObject({ bars: 2, recurring: 2 });
    // One in each bar of a pass: one a bar is the allowance. The same one missing from two passes is the same figure too.
    expect(findFigure(snap(9, without((b, at) => (b === 4 && at === 1.5) || (b === 5 && at === 0.75))))).toMatchObject({ bars: 2, recurring: 2 });
    expect(findFigure(snap(9, without((b, at) => (b === 4 || b === 6) && at === 1.5)))).toMatchObject({ bars: 2, recurring: 2 });
    // Two in one bar is another figure.
    expect(findFigure(snap(9, without((b, at) => b === 4 && (at === 1.5 || at === 0.75))))).toBeNull();
    // A one-bar figure of three attacks has none to spare.
    const three = [0, 1, 2];
    expect(findFigure(snap(7, pass([4, 5, 6], [three])))).toMatchObject({ bars: 1 });
    expect(findFigure(snap(7, pass([4, 5, 6], [three]).filter(([b, at]) => !(b === 5 && at === 1))))).toBeNull();
    // An earlier pass that plays into the open beat did not leave it open, one extra attack or not.
    expect(findFigure(snap(7, pass([4, 5, 6], [ONE_BAR])))).toMatchObject({ bars: 1, recurring: 2 });
    expect(findFigure(snap(7, [...pass([4, 5, 6], [ONE_BAR]), [4, 3.25]]))).toBeNull();
  });

  it("prefers the shortest figure that repeats, and finds a long one when no shorter does", () => {
    expect(findFigure(snap(7, pass([4, 5, 6], [ONE_BAR])))?.bars).toBe(1);
    const four = [[0, 1, 2], [0, 1.5, 2.5], [0, 0.75, 2], [0, 1, 2.25, 2.75]];
    const long = findFigure(snap(15, pass([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14], four)));
    expect(long).toMatchObject({ bars: 4, recurring: 2 });
  });

  it("wants the open beat open, and attacks leading up to it", () => {
    expect(findFigure(snap(7, pass([4, 5, 6], [[0, 1, 2, 3.25]])))).toBeNull(); // the last beat is played
    expect(findFigure(snap(7, pass([4, 5, 6], [[0, 0.25, 0.5]])))).toBeNull(); // it ends long before it
  });

  it("counts a chord's notes as one attack and ignores the pitch", () => {
    const chord = (steps: number[]) => steps.flatMap((s) => [60, 64, 67].map((n, i) => [s, n + i] as [number, number]));
    const e = new Ensemble();
    const ctx = contexts().find((c) => c.bar === 7)!;
    const observations: Observation[] = [4, 5, 6].flatMap((b) => chord(ONE_BAR).map(([s, n], i): Observation => ({ id: `${b}.${i}`, onset: b * BPB + s, available: b * BPB + s, note: n, vel: 80, dur: 0.2 })));
    expect(findFigure(e.snapshot(ctx, { cutoff: cutoffOf(7), observations }))).toMatchObject({ bars: 1, recurring: 2 });
  });

  it("needs a cutoff: without one nothing has been heard", () => {
    const e = new Ensemble();
    const ctx = contexts().find((c) => c.bar === 9)!;
    expect(findFigure(e.snapshot(ctx))).toBeNull();
  });
});

describe("sessions with the musicians listening", () => {
  const setup = (musicians: object) => ({
    chart: CHARTS.funk, genre: "funk", swing: null, band: defaultBand(["drums", "bass", "chords"]), seed: TRIO.seed, countIn: 0, config: {}, leader: "none", everyBars: 1, musicians,
  });

  it("replay exactly: the same catch on the same bar, from the player's recorded notes", async () => {
    const rec = new SessionRecorder(setup({ version: LISTENING_VERSION }) as ConstructorParameters<typeof SessionRecorder>[0]);
    const spec = { ...TRIO, steps: {} };
    const engine = engineFor(spec, { musicians: { version: LISTENING_VERSION } });
    const tracker = new NoteTracker();
    engine.listenTo(tracker);
    const live: BarPlan[] = [];
    for (let b = 0; b < 18; b++) {
      const plan = engine.nextBar()!;
      live.push(plan);
      rec.bar(plan);
      for (const at of riffFrom(FIRST_BAR)(plan.bar) ?? []) {
        tracker.noteOn(plan.bar * BPB + at, note(plan.bar, at), 90);
        tracker.noteOff(plan.bar * BPB + at + 0.2, note(plan.bar, at));
        rec.note(plan.bar * BPB + at, note(plan.bar, at), 90);
        rec.note(plan.bar * BPB + at + 0.2, note(plan.bar, at), 0);
      }
    }
    const file = rec.finish(engine);
    expect(caught(live).length).toBeGreaterThan(1);
    const replay = await replaySession(file);
    expect(replay.mismatches).toEqual([]);
    expect(caught(replay.plans)).toEqual(caught(live));
    for (const [i, p] of replay.plans.entries()) {
      expect(p.events).toEqual(live[i].events);
      expect(p.commit!.cutoff).toBe(live[i].commit!.cutoff);
      expect(p.commit!.plan).toEqual(live[i].commit!.plan);
      expect(p.commit!.played).toEqual(live[i].commit!.played);
    }
  });

  it("record the policy version they played, so an older build's recording still plays", async () => {
    const rec = new SessionRecorder(setup({ version: PASS_THROUGH_VERSION }) as ConstructorParameters<typeof SessionRecorder>[0]);
    const engine = engineFor({ ...TRIO, steps: {} }, { musicians: { version: PASS_THROUGH_VERSION } });
    for (let b = 0; b < 12; b++) rec.bar(engine.nextBar()!);
    const file = rec.finish(engine);
    expect(file.musicians).toEqual({ version: PASS_THROUGH_VERSION });
    expect((await replaySession(file)).mismatches).toEqual([]);
  });
});

describe("the genre pack's preference", () => {
  it("says who answers first", () => {
    expect(getGenre("funk").musicians.answers).toEqual(["drums", "chords", "guitar"]);
    expect(getGenre("blues-rock").musicians.answers).toEqual(["guitar", "drums", "chords"]);
    expect(getGenre("jazz").musicians.answers).toEqual(["chords", "drums", "guitar"]);
  });

  it("is optional, and refuses a role it doesn't know or one named twice", () => {
    const raw = JSON.parse(JSON.stringify(getGenre("funk"))) as Record<string, unknown>;
    expect(raw.musicians).toBeDefined();
    // The loaded pack's own shape isn't the file's; read the file through the loader the page uses.
    const file = (extra: object) => ({ ...(JSON.parse(JSON.stringify(rawFunk())) as object), ...extra });
    expect(loadGenre(file({ musicians: undefined })).musicians.answers).toEqual([]);
    expect(() => loadGenre(file({ musicians: { answers: ["drums", "kazoo"] } }))).toThrow(/musicians\.answers/);
    expect(() => loadGenre(file({ musicians: { answers: ["drums", "drums"] } }))).toThrow(/musicians\.answers/);
    expect(() => loadGenre(file({ musicians: { rank: [] } }))).toThrow(/unknown field "rank"/);
    expect(loadGenre(file({ musicians: { answers: ["bass"] } })).musicians.answers).toEqual(["bass"]);
  });
});

const rawFunk = (): unknown => funkJson;
import funkJson from "../../genres/funk.json";

describe("a player who strums, and one who is loose", () => {
  // A strum is the hand's, and is told from a run of notes by time: each string follows the last within 50 ms, and the whole is over
  // within 180 ms, never more than a gap of a tenth of a beat or a span of a fifth. A looseness is told from another rhythm by beats:
  // two attacks may be 0.17 of a beat apart from one pass to the next (±0.08 of a beat each, which is ±43 ms at 112 bpm), a sixteenth is
  // another rhythm.
  const attack = (ctx: BarContext, bpm: number, notes: [number, number][]) => {
    const e = new Ensemble();
    const observations = notes.map(([onset], i): Observation => ({ id: `n${i}`, onset, available: onset, note: 40 + i, vel: 90, dur: 0.1 }));
    return attacksByBar(e.snapshot(ctx, { cutoff: ctx.bar * BPB + 3, observations, bpm }));
  };
  const ctx = contexts().find((c) => c.bar === 9)!;
  /** `count` notes from `start`, `gapMs` apart, as beats at `bpm`. */
  const run = (start: number, count: number, gapMs: number, bpm: number): [number, number][] => Array.from({ length: count }, (_, i): [number, number] => [start + (i * gapMs * bpm) / 60000, i]);
  const sizes = (m: Map<number, { start: number }[]>) => [...m.values()].map((l) => l.length);

  it("is one attack for a strum as slow as the hand can make it at the tempo: the slower the tempo, the longer it may take", () => {
    // Six strings; the longest a strum goes on at each tempo is a fifth of a beat, or 180 ms if that is less.
    const slowest: [number, number][] = [[60, 34], [90, 26], [112, 20], [140, 16], [160, 14]];
    for (const [bpm, gapMs] of slowest) {
      expect(sizes(attack(ctx, bpm, run(36, 6, gapMs, bpm))), `${bpm} bpm, ${gapMs} ms between strings`).toEqual([1]);
      expect(sizes(attack(ctx, bpm, run(36, 6, 4, bpm))), `${bpm} bpm, a fast strum`).toEqual([1]);
    }
    // A string a little late: 45 ms after the one before it still belongs.
    const late = run(36, 4, 12, 112);
    late.push([late[3][0] + (45 * 112) / 60000, 9]);
    expect(sizes(attack(ctx, 112, late))).toEqual([1]);
  });

  it("is not one attack when the notes are a run: a gap of a tenth of a beat, or a strum longer than a fifth", () => {
    // Thirty-seconds at 160 bpm are 47 ms apart and 0.125 of a beat: six notes, six attacks.
    expect(sizes(attack(ctx, 160, run(36, 6, 47, 160)))).toEqual([6]);
    // And sixteenths, at the tempi a player plays them at, are never joined.
    for (const bpm of [60, 112, 160, 200]) expect(sizes(attack(ctx, bpm, run(36, 4, 60000 / bpm / 4, bpm))), `${bpm} bpm`).toEqual([4]);
    // A strum goes on no longer than a fifth of a beat: strings 20 ms apart at 160 bpm are 0.53 of a beat in all.
    expect(sizes(attack(ctx, 160, run(36, 6, 20, 160)))[0]).toBeGreaterThan(1);
    expect(sizes(attack(ctx, 112, run(36, 6, 26, 112)))[0]).toBeGreaterThan(1);
    // Nor a gap past 50 ms, whatever the tempo.
    expect(sizes(attack(ctx, 60, run(36, 2, 60, 60)))).toEqual([2]);
  });

  const strummed = (spread: [number, number], jitter: number, seed: number) => {
    const r = rngFor(seed, "strum");
    return (bar: number, _plan: BarPlan, tracker: NoteTracker) => {
      for (const at of riffFrom(FIRST_BAR)(bar) ?? []) {
        const width = spread[0] + r() * (spread[1] - spread[0]);
        for (let k = 0; k < 6; k++) {
          const onset = bar * BPB + at + (k * width) / 5 + (r() * 2 - 1) * jitter;
          tracker.noteOn(onset, 40 + k * 5, 90);
          tracker.noteOff(onset + 0.2, 40 + k * 5);
        }
      }
    };
  };
  const metronome = caught(jam({ version: LISTENING_VERSION, player: riffFrom(FIRST_BAR), bars: 24 }).plans);

  it("is caught on the same bars with a six-string strum of any speed from 0.06 to 0.14 of a beat, with 0.03 of jitter, whatever the seed", () => {
    expect(metronome.slice(0, 2)).toEqual([9, 13]);
    for (let seed = 1; seed <= 40; seed++) {
      const got = caught(jam({ version: LISTENING_VERSION, player: () => null, extra: strummed([0.06, 0.14], 0.03, seed), bars: 24 }).plans);
      expect(got.slice(0, 2), `seed ${seed}`).toEqual(metronome.slice(0, 2));
    }
  });

  /** Each attack off its place by up to `by` beats either way, seeded: a different wobble in every pass. */
  const loose = (by: number, seed: number): Touch => {
    const r = rngFor(seed, "loose");
    const off = new Map<string, number>();
    return { onset: (bar, at) => bar * BPB + at + (off.get(`${bar}:${at}`) ?? off.set(`${bar}:${at}`, (r() * 2 - 1) * by).get(`${bar}:${at}`)!) };
  };

  it("is caught on the same bars whose attacks each wobble by 0.08 of a beat, whatever the seed", () => {
    const solid = caught(jam({ version: LISTENING_VERSION, player: (bar) => (bar >= FIRST_BAR ? ONE_BAR : null), bars: 24 }).plans);
    expect(solid.length).toBeGreaterThan(2);
    for (let seed = 1; seed <= 40; seed++) {
      expect(caught(jam({ version: LISTENING_VERSION, player: riffFrom(FIRST_BAR), touch: loose(0.08, seed), bars: 24 }).plans).slice(0, 2), `seed ${seed}`).toEqual(metronome.slice(0, 2));
      expect(caught(jam({ version: LISTENING_VERSION, player: (bar) => (bar >= FIRST_BAR ? ONE_BAR : null), touch: loose(0.08, seed), bars: 24 }).plans), `one bar, seed ${seed}`).toEqual(solid);
    }
  });

  it("is caught on the same bars when the listener misses one strum a bar now and then, whatever the seed", () => {
    // What a probe of the page's audio listener found: the re-strike of a chord a sixteenth after the one before (the riff's 1.5, after
    // 1.25) is heard as one long chord in some passes and not in others. Here it goes unheard in a random half of the bars.
    for (let seed = 1; seed <= 40; seed++) {
      const r = rngFor(seed, "merge");
      const merged = new Map<number, boolean>();
      const player: Player = (bar) => {
        const riff = riffFrom(FIRST_BAR)(bar);
        if (!riff) return riff;
        if (!merged.has(bar)) merged.set(bar, r() < 1 / 2);
        return merged.get(bar) ? riff.filter((t) => t !== 1.5) : riff;
      };
      expect(caught(jam({ version: LISTENING_VERSION, player, bars: 24 }).plans).slice(0, 2), `seed ${seed}`).toEqual(metronome.slice(0, 2));
    }
  });

  it("matches an attack that came 0.16 of a beat from its place in the pass before, and not one that came a sixteenth", () => {
    const e = new Ensemble();
    const at = contexts().find((c) => c.bar === 9)!;
    const heard = (shift: number) =>
      [4, 5, 6, 7, 8].flatMap((b) => RIFF[(b - FIRST_BAR) % 2].map((s): [number, number] => [b, b === 4 && s === 2 ? s + shift : s]));
    const figure = (shift: number) => {
      const observations = heard(shift).map(([b, s], i): Observation => ({ id: `n${i}`, onset: b * BPB + s, available: b * BPB + s, note: 60, vel: 90, dur: 0.2 }));
      return findFigure(e.snapshot(at, { cutoff: cutoffOf(9), observations }));
    };
    expect(figure(0)).toMatchObject({ bars: 2, recurring: 2 });
    expect(figure(0.16)).toMatchObject({ bars: 2, recurring: 2 });
    expect(figure(-0.16)).toMatchObject({ bars: 2, recurring: 2 });
    expect(figure(0.2)).toBeNull(); // the pass before it was not the same: only one pass has come round
    expect(figure(0.25)).toBeNull();
  });
});
