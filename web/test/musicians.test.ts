// v0.7.1, increment 1: role memory is explicit and every role plays through a
// pass-through policy. With the musicians on or off the band plays the same
// notes as v0.7; the golden hashes in fixtures/musicians-baseline.json come
// from the v0.7 engine, before role memory moved out of the generator.
// Regenerate them only from the v0.7 tree (f8abd2b), never from this one: they
// are what "unchanged" is measured against. (Once, the plan hashes were re-taken
// with numbers rounded to a millionth, so arm64 and x64 agree; that was done only
// after this tree still gave v0.7's exact hashes for every song.)
import { describe, expect, it } from "vitest";
import { defaultBand } from "../src/core/band";
import type { BarContext } from "../src/core/engine";
import { GrooveGenerator } from "../src/core/groove";
import { COMPING_VERSION, Ensemble, HARMONY_VERSION, MUSICIANS_VERSION, MUSICIAN_VERSIONS, PASS_THROUGH_VERSION, deepFreeze, passThrough, type Policies, type Policy, type RoleIntention } from "../src/core/musicians";
import { barHash } from "../src/core/rand";
import { replaySession, SessionRecorder } from "../src/core/session";
import { PARTS, type Part } from "../src/core/types";
import baselineJson from "./fixtures/musicians-baseline.json";
import { applySteps, barHashes, CHARTS, engineFor, planWithoutCommit, playSong, SONGS, type SongSpec } from "./musicians-songs";

const baseline = baselineJson as Record<string, string[]>;
/** The last policy version whose bars are the v0.7 ones whenever nobody plays: version 4 shares the comping slots, so a lineup with keys and guitar sounds different. */
const ON = { musicians: { version: HARMONY_VERSION } };
const song = (name: string) => SONGS.find((s) => s.name === name)!;
const JAZZ = song("jazz default");
const SIX = song("jazz, all six roles");

/** Every bar's context, as the engine assembled it for the part generators. */
function contexts(spec: SongSpec): BarContext[] {
  const gen = new GrooveGenerator();
  const out: BarContext[] = [];
  const engine = engineFor(spec, { generator: { generate: (ctx) => (ctx.stingersOnly ? gen.generate(ctx) : (out.push(ctx), gen.generate(ctx))) } });
  for (let b = 0; b < 60 && engine.nextBar(); b++) applySteps(engine, spec, b);
  return out;
}

const act = (role: Part, action: "keep" | "rest"): Policy => (s) => ({ ...passThrough(role)(s, {})!, action });
const throws: Policy = () => {
  throw new Error("boom");
};

describe("pass-through musicians", () => {
  it("has a baseline for every song, and no other", () => {
    expect(Object.keys(baseline).sort()).toEqual(SONGS.map((s) => s.name).sort());
  });

  // Every version before the comping slots, the pass-through and the listening policies alike: with no player to hear they are v0.7.
  // (Version 4 changes what keys and guitar, the pad and the percussion play together; musicians-comping.test.ts holds it to account.)
  for (const spec of SONGS) for (const version of MUSICIAN_VERSIONS.filter((v) => v < COMPING_VERSION)) {
    it(`play ${spec.name} as v0.7 did, with the musicians off and on (policy version ${version})`, () => {
      const off = playSong(spec).plans;
      const on = playSong(spec, { musicians: { version } }).plans;
      expect(barHashes(off)).toEqual(baseline[spec.name]);
      expect(barHashes(on)).toEqual(baseline[spec.name]);
      // Not just the hashes: every field of every plan, the notes in the same order.
      expect(on.map(planWithoutCommit)).toEqual(off.map(planWithoutCommit));
      expect(off.some((p) => p.commit)).toBe(false);
      for (const p of on) {
        expect(p.commit?.planId).toBe(`${p.bar}.0`);
        expect(p.commit?.hash).toBe(barHash(p.events));
        expect(p.commit?.fallbacks).toBeUndefined();
        expect(Object.values(p.commit!.played).every((a) => a === "keep")).toBe(true);
        expect(p.repeated).toEqual([]);
      }
    });
  }

  it("keep the same notes when switched on and off in the middle of a song", () => {
    const spec = song("funk, all six roles");
    const engine = engineFor(spec);
    const plans = [];
    for (let b = 0; b < 60; b++) {
      const p = engine.nextBar();
      if (!p) break;
      plans.push(p);
      applySteps(engine, spec, b);
      if (b === 9) engine.setMusicians(true, HARMONY_VERSION);
      if (b === 20) engine.setMusicians(false);
    }
    expect(barHashes(plans)).toEqual(baseline[spec.name]);
    expect(plans.map((p) => !!p.commit)).toEqual(plans.map((p) => p.bar >= 10 && p.bar <= 20));
    expect(engine.controls.filter((c) => c.kind === "musicians")).toEqual([{ at: 9, kind: "musicians", on: true, version: HARMONY_VERSION }, { at: 20, kind: "musicians", on: false }]);
  });

  it("refuse a policy version they don't know, and play every version they do", () => {
    const unknown = Math.max(...MUSICIAN_VERSIONS) + 1;
    expect(() => engineFor(JAZZ, { musicians: { version: unknown } })).toThrow(new RegExp(`version ${unknown}`));
    expect(() => engineFor(JAZZ).setMusicians(true, unknown)).toThrow(new RegExp(`version ${unknown}`));
    expect(MUSICIAN_VERSIONS).toContain(PASS_THROUGH_VERSION);
    expect(MUSICIAN_VERSIONS).toContain(MUSICIANS_VERSION);
    for (const version of MUSICIAN_VERSIONS) expect(() => engineFor(JAZZ, { musicians: { version } })).not.toThrow();
  });

  it("read a control with no version as the pass-through, so an older recording still plays", () => {
    const e = engineFor(JAZZ, { script: [{ at: 3, kind: "musicians", on: true }] });
    for (let b = 0; b < 8; b++) e.nextBar();
    expect(e.musicians).toBe(true);
    expect(e.controls).toContainEqual({ at: 3, kind: "musicians", on: true, version: PASS_THROUGH_VERSION });
    const late = engineFor(JAZZ, { script: [{ at: 0, kind: "musicians", on: true, version: 99 }] });
    late.nextBar();
    expect(() => late.nextBar()).toThrow(/version 99/);
  });

  it("don't combine with a part generator of someone else's", () => {
    const own = { generate: () => ({}) };
    expect(() => engineFor(JAZZ, { generator: own, musicians: { version: MUSICIANS_VERSION } })).toThrow(/custom part generator/);
    expect(() => engineFor(JAZZ, { generator: own }).setMusicians(true)).toThrow(/custom part generator/);
    expect(() => engineFor(JAZZ, { generator: own }).setMusicians(false)).not.toThrow();
  });
});

describe("sessions", () => {
  const setup = (spec: SongSpec, extra: object = {}) => ({
    chart: CHARTS[spec.genre], genre: spec.genre, swing: null, band: defaultBand(["drums", "bass", "chords"]), seed: spec.seed, countIn: spec.countIn ?? 0, config: {}, leader: "none", everyBars: 1, ...extra,
  });

  it("record the musicians from the first bar and replay exactly", async () => {
    const spec = { ...JAZZ, steps: { 6: [{ cue: "build" as const }] } };
    const rec = new SessionRecorder(setup(spec, { musicians: { version: MUSICIANS_VERSION } }));
    const e = engineFor({ ...spec, lineup: ["drums", "bass", "chords"] }, ON);
    for (let b = 0; b < 16; b++) {
      rec.bar(e.nextBar()!);
      applySteps(e, spec, b);
    }
    const f = rec.finish(e);
    expect(f.musicians).toEqual({ version: MUSICIANS_VERSION });
    const replay = await replaySession(f);
    expect(replay.mismatches).toEqual([]);
    expect(replay.plans.every((p) => p.commit)).toBe(true);
  });

  it("record a switch as a control and replay it exactly", async () => {
    const spec = { ...JAZZ, steps: {} };
    const rec = new SessionRecorder(setup(spec));
    const e = engineFor({ ...spec, lineup: ["drums", "bass", "chords"] });
    for (let b = 0; b < 16; b++) {
      rec.bar(e.nextBar()!);
      if (b === 5) e.setMusicians(true);
    }
    const f = rec.finish(e);
    expect(f.musicians).toBeUndefined();
    expect(f.controls).toContainEqual({ at: 5, kind: "musicians", on: true, version: MUSICIANS_VERSION });
    const replay = await replaySession(f);
    expect(replay.mismatches).toEqual([]);
    expect(replay.plans.map((p) => !!p.commit)).toEqual(replay.plans.map((p) => p.bar >= 6));
  });

  it("without the setting select the v0.7 path", () => {
    const rec = new SessionRecorder(setup(JAZZ));
    const e = engineFor(JAZZ);
    e.nextBar();
    expect(e.musicians).toBe(false);
    expect("musicians" in rec.finish(e)).toBe(false);
  });
});

describe("role memory", () => {
  const ctxs = contexts(SIX);

  it("is touched only when a bar is published: dropped drafts and prepared fallbacks change nothing", () => {
    const clean = new Ensemble();
    const messy = new Ensemble();
    for (const ctx of ctxs) {
      const want = clean.draft(ctx);
      const before = JSON.stringify(messy.memory);

      messy.draft(ctx); // a draft nobody publishes
      messy.draft(ctx, { revision: 3 }); // a revised one
      const own = { ...messy.policies };
      for (const p of PARTS) messy.policies[p] = throws;
      const fallback = messy.draft(ctx); // every role missing: all play their fallback
      for (const p of PARTS) messy.policies[p] = act(p, "rest");
      messy.draft(ctx); // every role resting
      for (const p of PARTS) delete messy.policies[p];
      Object.assign(messy.policies, own);
      expect(JSON.stringify(messy.memory)).toBe(before);

      const got = messy.draft(ctx);
      expect(got).toEqual(want);
      expect(fallback.events).toEqual(want.events); // the fallback is the groove from the same memory
      expect(fallback.nextMemory).toEqual(want.nextMemory);
      clean.commit(want, "x");
      messy.commit(got, "x");
    }
    expect(messy.memory).toEqual(clean.memory);
    // The song did move the memory, so the comparison above means something.
    expect(clean.memory.bass?.last).not.toBe(38);
    expect(clean.memory.chords?.voicing?.length).toBeGreaterThan(0);
    expect(clean.memory.guitar?.voicing?.length).toBeGreaterThan(0);
  });

  it("is stored once: a bar retried or delivered late is ignored", () => {
    const e = new Ensemble();
    const [a, b] = [e.draft(ctxs[3]), e.draft(ctxs[4])];
    expect(e.draft(ctxs[3])).toEqual(a); // a retry plays the same notes
    expect(e.commit(b, "b")?.bar).toBe(ctxs[4].bar);
    const after = JSON.stringify(e.memory);
    expect(e.commit(b, "b")).toBeNull();
    expect(e.commit(a, "a")).toBeNull(); // the earlier bar's draft, delivered after
    expect(JSON.stringify(e.memory)).toBe(after);
  });

  it("can't be changed by a policy that tries", () => {
    const e = new Ensemble();
    for (const ctx of ctxs.slice(0, 4)) e.commit(e.draft(ctx), "x");
    const before = JSON.stringify(e.memory);
    e.policies.bass = (s, m) => {
      (m as { last: number }).last = 1;
      return passThrough("bass")(s, m);
    };
    e.policies.chords = (s, m) => {
      m.voicing!.push(1);
      return passThrough("chords")(s, m);
    };
    e.policies.drums = (s) => {
      (s.slots as unknown[]).length = 0;
      return passThrough("drums")(s, {});
    };
    const d = e.draft(ctxs[4]);
    expect(Object.keys(d.fallbacks).sort()).toEqual(["bass", "chords", "drums"]);
    expect(JSON.stringify(e.memory)).toBe(before);
    delete e.policies.bass;
    delete e.policies.chords;
    delete e.policies.drums;
    expect(d.events).toEqual(new Ensemble({ memory: e.memory }).draft(ctxs[4]).events);
  });
});

describe("an intentional rest", () => {
  const ctx = contexts(JAZZ)[8];
  const rest = (...roles: Part[]): Policies => Object.fromEntries(roles.map((r) => [r, act(r, "rest")]));

  it("is an empty bar for keys over a chord change, and leaves the voicing where it was", () => {
    expect(ctx.slots.length).toBe(2);
    const e = new Ensemble();
    for (const c of contexts(JAZZ).slice(0, 8)) e.commit(e.draft(c), "x");
    const voicing = e.memory.chords!.voicing;
    const played = e.draft(ctx);
    expect(played.events.chords!.some((n) => n.start >= ctx.slots[1].start)).toBe(true);

    e.policies.chords = act("chords", "rest");
    const rested = e.draft(ctx);
    expect(rested.events.chords).toEqual([]);
    expect(rested.played.chords).toBe("rest");
    expect(rested.fallbacks).toEqual({});
    expect(rested.events.drums).toEqual(played.events.drums);
    expect(rested.events.bass).toEqual(played.events.bass);
    expect(e.commit(rested, "x")?.played.chords).toBe("rest");
    expect(e.memory.chords!.voicing).toEqual(voicing);
  });

  it("is honoured by the engine: no keys, the layer stays, nothing is repeated", () => {
    const base = playSong(JAZZ, ON).plans;
    const plans = playSong(JAZZ, { ...ON, policies: { chords: (s) => act("chords", s.bar % 2 ? "rest" : "keep")(s, {}) } }).plans;
    const rests = plans.filter((p) => p.kind === "play" && p.bar % 2);
    expect(rests.length).toBeGreaterThan(5);
    for (const p of rests) {
      expect(p.events.filter((n) => n.part === "chords")).toEqual([]);
      expect(p.layers).toContain("chords");
      expect(p.repeated).toEqual([]);
      expect(p.commit?.played.chords).toBe("rest");
      // Everyone else plays on as if nothing happened.
      const rest = (x: typeof p) => x.events.filter((n) => n.part !== "chords");
      expect(rest(p)).toEqual(rest(base[p.bar]));
    }
  });

  it("is not taken on the count-in or the final bar, which belong to the arrangement", () => {
    const plans = playSong({ ...JAZZ, countIn: 1 }, { ...ON, policies: rest("drums", "bass", "chords") }).plans;
    expect(plans[0].kind).toBe("count_in");
    expect(plans[0].events.some((n) => n.part === "drums")).toBe(true);
    expect(plans[0].commit?.played.drums).toBe("keep");
    const last = plans[plans.length - 1];
    expect(last.kind).toBe("ending");
    expect(last.events.some((n) => n.part === "chords")).toBe(true);
    expect(last.commit?.played).toEqual({ drums: "keep", bass: "keep", chords: "keep" });
    expect(plans[3].events).toEqual([]);
  });
});

describe("a missing role", () => {
  it("plays its fallback groove on time and leaves the others as they were", () => {
    const spec = song("funk, all six roles");
    const policies: Policies = {
      bass: throws,
      chords: () => null,
      guitar: (s) => ({ ...passThrough("guitar")(s, {})!, bar: s.bar + 1 }),
      pad: (s) => {
        (s as { bar: number }).bar = -1;
        return null;
      },
    };
    const plans = playSong(spec, { ...ON, policies }).plans;
    expect(barHashes(plans)).toEqual(baseline[spec.name]);
    for (const p of plans) {
      expect(p.repeated).toEqual([]);
      const asked = Object.keys(p.commit!.played).filter((l) => l in policies) as Part[];
      expect(Object.keys(p.commit!.fallbacks ?? {}).sort()).toEqual([...asked].sort());
      for (const role of asked) expect(p.commit!.played[role]).toBe("keep");
    }
    // The reason is a stable code; the error's own text sits apart, where comparisons ignore it.
    const commit = plans.find((p) => p.layers.includes("bass") && p.layers.includes("pad"))!.commit!;
    expect(commit.fallbacks).toEqual({ bass: "policy_failed", chords: "no_intention", guitar: "stale", pad: "policy_failed" });
    expect(commit.fallbackDetail?.bass).toMatch(/boom/);
    expect(Object.keys(commit.fallbacks!)).toEqual(PARTS.filter((p) => p in commit.fallbacks!));
  });

  it("refuses an action it doesn't know, and plays the groove", () => {
    const spec = song("funk, all six roles");
    const bad = (action: unknown): Policy => (s) => ({ ...passThrough("bass")(s, {})!, action: action as "keep" });
    for (const action of ["dance", undefined, "catch"]) {
      const plans = playSong(spec, { ...ON, policies: { bass: bad(action) } }).plans;
      expect(barHashes(plans)).toEqual(baseline[spec.name]);
      for (const p of plans) {
        if (!p.layers.includes("bass")) continue;
        expect(p.commit!.fallbacks?.bass).toBe("invalid_action");
        expect(p.commit!.played.bass).toBe("keep");
      }
    }
    const alt: Policy = (s) => ({ ...passThrough("bass")(s, {})!, alternative: "dance" as "keep" });
    expect(playSong(spec, { ...ON, policies: { bass: alt } }).plans.find((p) => p.layers.includes("bass"))!.commit!.fallbacks?.bass).toBe("invalid_action");
  });

  it("is silent, not fatal, when even the groove fails", () => {
    const [ctx] = contexts(SIX).filter((c) => c.kind === "play");
    const warned: string[] = [];
    const e = new Ensemble({ warn: (m) => warned.push(m) });
    const ok = e.draft(ctx);
    const broken = e.draft({ ...ctx, genre: { ...ctx.genre, chords: undefined as never } });
    expect(broken.events.chords).toEqual([]);
    expect(broken.fallbacks.chords).toBe("realization_failed");
    expect(broken.detail.chords).toMatch(/fallback failed/);
    expect(broken.played.chords).toBe("silent");
    expect(warned.length).toBe(1);
    expect(warned[0]).toMatch(/chords played nothing in bar/);
    expect(broken.nextMemory.chords).toEqual(e.memory.chords ?? { voicing: null });
    expect(broken.events.drums).toEqual(ok.events.drums);
    expect(broken.events.bass).toEqual(ok.events.bass);
  });
});

describe("proposal order", () => {
  it("doesn't change the plan, the notes or the memory", () => {
    const ctxs = contexts(SIX);
    const policies = (seen: Part[]): Policies => {
      const spy = (role: Part, inner: Policy): Policy => (s, m) => (seen.push(role), inner(s, m));
      return {
        drums: spy("drums", passThrough("drums")),
        bass: spy("bass", passThrough("bass")),
        chords: spy("chords", (s, m) => act("chords", s.bar % 3 === 0 ? "rest" : "keep")(s, m)),
        guitar: spy("guitar", (s, m) => (s.bar % 5 === 0 ? throws(s, m) : passThrough("guitar")(s, m))),
        pad: spy("pad", passThrough("pad")),
        percussion: spy("percussion", passThrough("percussion")),
      };
    };
    const orders = [(p: Part[]) => p, (p: Part[]) => [...p].reverse(), (p: Part[]) => [...p.slice(2), ...p.slice(0, 2)]];
    const seen = orders.map(() => [] as Part[]);
    const runs = orders.map((order, i) => {
      const e = new Ensemble({ policies: policies(seen[i]) });
      return ctxs.map((ctx) => {
        const d = e.draft({ ...ctx, parts: order(ctx.parts) });
        return { draft: d, commit: e.commit(d, "x") };
      });
    });
    expect(seen[1]).not.toEqual(seen[0]);
    expect(seen[2]).not.toEqual(seen[0]);
    expect(seen[1].slice(0, 6)).toEqual([...seen[0].slice(0, 6)].reverse());
    for (const run of runs.slice(1)) expect(run).toEqual(runs[0]);
    // The rests and fallbacks did happen, so the comparison covers them.
    expect(runs[0].some((r) => r.draft.plan.actions.chords === "rest")).toBe(true);
    expect(runs[0].some((r) => r.draft.fallbacks.guitar)).toBe(true);
  });
});

describe("a drummer's rest", () => {
  it("never takes the fill or the crash the arrangement asked for", () => {
    const plain = playSong(JAZZ, ON).plans;
    const plans = playSong(JAZZ, { ...ON, policies: { drums: act("drums", "rest") } }).plans;
    const withStinger = plans.filter((p) => p.kind === "play" && p.stingers.length && p.layers.includes("drums"));
    expect(withStinger.length).toBeGreaterThan(1);
    for (const p of withStinger) {
      expect(p.events.filter((n) => n.part === "drums")).toEqual(plain[p.bar].events.filter((n) => n.part === "drums"));
      expect(p.commit?.played.drums).toBe("keep");
    }
    const ordinary = plans.filter((p) => p.kind === "play" && !p.stingers.length && p.layers.includes("drums"));
    expect(ordinary.length).toBeGreaterThan(5);
    for (const p of ordinary) {
      expect(p.events.filter((n) => n.part === "drums")).toEqual([]);
      expect(p.commit?.played.drums).toBe("rest");
    }
  });
});

describe("the ensemble's steps", () => {
  const ctxs = contexts(SIX);
  const ctx = ctxs[5];

  it("draft is settle over propose, and a bar's intentions can arrive another way", () => {
    const e = new Ensemble({ policies: { chords: act("chords", "rest") } });
    for (const c of ctxs.slice(0, 5)) e.commit(e.draft(c), "x");
    const snap = e.snapshot(ctx);
    const proposal = e.propose(snap, { order: ctx.parts });
    expect(e.settle(ctx, snap, proposal)).toEqual(e.draft(ctx));
    expect(Object.keys(proposal.intentions)).toEqual(expect.arrayContaining(["drums", "chords"]));

    // The same intentions delivered with the draft, as a provider that answered on its own would.
    const given = e.draft(ctx, { intentions: proposal.intentions });
    expect(given).toEqual(e.draft(ctx));
  });

  it("falls back for an intention that is late, for another bar or revision, missing or invalid", () => {
    const e = new Ensemble();
    const ok = (role: Part, extra: Partial<RoleIntention> = {}): RoleIntention => ({ role, bar: ctx.bar, revision: 0, action: "keep", ...extra });
    const d = e.draft(ctx, {
      intentions: {
        drums: ok("drums", { bar: ctx.bar - 1 }), // a bar that has gone
        bass: ok("bass", { revision: 2 }), // a revision nobody asked for
        chords: null, // none
        guitar: ok("guitar", { action: "dance" as "keep" }),
        pad: ok("pad", { role: "guitar" }), // another role's
        percussion: ok("percussion"),
      },
    });
    expect(d.fallbacks).toEqual({ drums: "stale", bass: "stale", chords: "no_intention", guitar: "invalid_action", pad: "stale" });
    expect(Object.values(d.played).every((a) => a === "keep")).toBe(true);
    expect(d.events).toEqual(e.draft(ctx).events);
  });

  it("carries the plan the roles played onto the commit", () => {
    const e = new Ensemble({ policies: { chords: act("chords", "rest") } });
    const d = e.draft(ctx);
    const c = e.commit(d, "h")!;
    expect(c.plan).toBe(d.plan);
    expect(c.planId).toBe(c.plan.id);
    expect(c.plan.actions.chords).toBe("rest");
    expect(c.plan.actions.drums).toBe("keep");
    expect(c.plan.active).toEqual(PARTS.filter((p) => ctx.parts.includes(p)));
    expect(Object.isFrozen(c.plan)).toBe(true);
  });

  it("freezes everything a policy is handed, all the way down", () => {
    const e = new Ensemble();
    for (const c of ctxs.slice(0, 5)) e.commit(e.draft(c), "x");
    const seen: { recent: boolean; obs: boolean; memory: boolean; slots: boolean }[] = [];
    e.policies.chords = (s, m) => {
      const recentDrums = s.recent.drums ?? [];
      seen.push({ recent: Object.isFrozen(s.recent) && recentDrums.length > 0 && recentDrums.every((n) => Object.isFrozen(n)), obs: s.observations.every((o) => Object.isFrozen(o)), memory: Object.isFrozen(m.voicing), slots: s.slots.every((x) => Object.isFrozen(x)) });
      return passThrough("chords")(s, m);
    };
    const obs = [{ id: "a", onset: ctx.bar * ctx.bpb - 2, available: ctx.bar * ctx.bpb - 2, note: 60, vel: 80, dur: 0.5 }];
    e.draft(ctx, { observations: obs, cutoff: ctx.bar * ctx.bpb - 1 });
    expect(seen).toEqual([{ recent: true, obs: true, memory: true, slots: true }]);
    expect(Object.isFrozen(obs[0])).toBe(false); // the caller's own are copied, not frozen out from under it
    const deep = deepFreeze({ a: [{ b: [1] }] });
    expect(Object.isFrozen(deep.a[0].b)).toBe(true);
  });

  it("shows the next snapshot what the last bar sounded", () => {
    const e = new Ensemble();
    expect(e.snapshot(ctxs[0]).recent).toEqual({});
    const d = e.draft(ctxs[0]);
    e.commit(d, "x");
    expect(e.snapshot(ctxs[1]).recent.drums).toEqual(d.events.drums);
    expect(e.snapshot(ctxs[1]).stingers).toEqual(ctxs[1].stingers);
    expect(e.snapshot(ctxs[1]).next).toBe(ctxs[1].next?.symbol ?? null);
  });
});
