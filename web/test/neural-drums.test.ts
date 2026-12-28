// Neural June (drums) on the Ensemble seam: she has the right version of a bar ready whatever the arrangement and the
// bandleader decide after it was asked for, and gives way to the rule-based drummer whenever she hasn't.
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadChart, type ChartJSON } from "../src/core/chart";
import { Engine, type BarPlan, type CommittedBar, type UpcomingBar } from "../src/core/engine";
import { getGenre } from "../src/core/genres";
import { DRUM } from "../src/core/groove";
import { MUSICIANS_VERSION } from "../src/core/musicians";
import { NeuralDrumsRealizer, versionsFor, type DrumAsk, type NeuralDrumsConfig } from "../src/core/neural-drums";
import { checkSession, SessionPlayer, SessionRecorder, summarizeBar } from "../src/core/session";
import type { NoteEvent } from "../src/core/types";

const CHART: ChartJSON = {
  title: "June Test", genre: "funk", bpm: 112, key: "Fm", time_sig: "4/4", phrase_bars: 4, count_in: 1,
  sections: [
    { name: "verse", bars: 8, intensity: 0.55, chords: ["Fm", "Fm", "Db", "Eb", "Fm", "Db", "Bbm", "C7"] },
    { name: "bridge", bars: 4, intensity: 0.8, chords: ["Db", "Eb", "Fm", "C7"] },
  ],
  form: ["verse", "bridge"],
};

interface Body {
  bars: { chord: string; swing: number; events: NoteEvent[] }[];
  versions: DrumAsk[];
  new_section: boolean;
  swing: { amount: number; unit: number };
}

const hit = (start: number, note: number, vel = 90): NoteEvent => ({ start, dur: 0.1, note, vel, part: "drums" });
/** A server whose notes say which version they are: the snare's velocity is 100 + level, a fill has toms, a crash a crash. */
const answer = (a: DrumAsk) => ({
  events: [
    ...(a.crash ? [hit(0, DRUM.crash)] : []), hit(0, DRUM.kick), hit(1, DRUM.snare, 100 + a.level), hit(1.5, a.cymbal === "ride" ? DRUM.ride : DRUM.hat),
    ...(a.fill ? [hit(3, DRUM.tomHi), hit(3.5, DRUM.tomLo)] : [hit(3, DRUM.snare, 100 + a.level)]),
  ],
  fill: a.fill ? { from: a.fill === 2 ? 2 : 3, to: 4 } : null,
});

const flush = async () => {
  for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
};

function serve(reply: (b: Body) => unknown = (b) => ({ versions: b.versions.map(answer), latency_ms: 30, style: "FUNK" })) {
  const asked: Body[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    const b = JSON.parse(String(init?.body)) as Body;
    asked.push(b);
    return new Response(JSON.stringify(reply(b)), { status: 200 });
  }));
  return asked;
}

function band(opts: { config?: Partial<NeuralDrumsConfig>; loop?: boolean; onBar?: (c: CommittedBar) => void; musicians?: boolean; chart?: ChartJSON } = {}) {
  const chart = loadChart(opts.chart ?? CHART);
  const june = new NeuralDrumsRealizer(() => ({ enabled: true, style: "AUTO", ...opts.config }));
  const engine = new Engine(chart, {
    seed: 7, genre: getGenre("funk"), countIn: 1, config: { loop: opts.loop ?? false },
    ...(opts.musicians === false ? {} : { musicians: { version: MUSICIANS_VERSION } }),
    realizers: { drums: june.realizer },
    onBarCommitted: (c) => {
      june.onBarCommitted(c);
      opts.onBar?.(c);
    },
  });
  return { chart, june, engine };
}

/** A bar's drums on the grid it was recorded on. */
const drumsOf = (p: BarPlan) => p.commit!.notes?.drums ?? null;
const toms = (ev: NoteEvent[]) => ev.some((e) => e.note === DRUM.tomHi && e.vel === 90);

describe("neural June", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("asks for the bar as expected first, then the ways it can still change", () => {
    const up: UpcomingBar = { bar: 9, section: "bridge", barInPhrase: 0, lastBarOfSection: false, level: 2, feel: "normal", cymbal: "ride", stingers: ["crash"], ending: false, swing: 0.1 };
    const got = versionsFor(up, false).map((a) => `${a.level}${a.fill ? `f${a.fill}` : ""}${a.crash ? "c" : ""}`);
    expect(got).toEqual(["2c", "2", "2f1", "3c", "1c"]);
    const last = versionsFor({ ...up, lastBarOfSection: true, stingers: ["fill"], level: 3 }, false).map((a) => `${a.level}${a.fill ? `f${a.fill}` : ""}${a.crash ? "c" : ""}`);
    expect(last).toEqual(["3f2", "3", "2f2", "3c"]);
    // Her own phrase-end fill is one more version, never the only one: a catch or a jump needs the plain groove.
    expect(versionsFor({ ...up, stingers: [] }, true).slice(0, 2).map((a) => a.fill)).toEqual([1, 0]);
  });

  it("the engine's upcoming bar is the bar it then plays, through sections, the loop and the ending", () => {
    serve();
    for (const loop of [false, true]) {
      let expected: UpcomingBar | null = null;
      let checked = 0;
      const { engine } = band({
        loop,
        onBar: ({ ctx, upcoming, swing }) => {
          if (expected) {
            const { bar, section, barInPhrase, lastBarOfSection, level, feel, cymbal, stingers } = ctx;
            expect({ bar, section, barInPhrase, lastBarOfSection, level, feel, cymbal, stingers, ending: ctx.kind === "ending", swing }).toEqual(expected);
            checked++;
          }
          expected = upcoming;
        },
      });
      for (let i = 0; i < 27; i++) if (!engine.nextBar()) break;
      expect(checked).toBe(loop ? 26 : 12);
    }
  });

  it("plays from the first bar, with the fill, the crash and the ride where the arrangement puts them, and replays offline note for note", async () => {
    const asked = serve();
    const { engine, june } = band();
    const rec = new SessionRecorder({ chart: CHART, genre: "funk", swing: null, band: engine.band, seed: 7, countIn: 1, config: { loop: false }, leader: "none", everyBars: 4, musicians: { version: MUSICIANS_VERSION } });
    const plans: BarPlan[] = [];
    for (let p = engine.nextBar(); p; p = engine.nextBar()) {
      plans.push(p);
      rec.bar(p);
      await flush();
    }
    const play = plans.slice(1);
    expect(play).toHaveLength(12);
    for (const p of play) expect(drumsOf(p), `bar ${p.bar}`).not.toBeNull();
    expect(june.stats).toMatchObject({ hits: 12, fallbacks: 0 });
    // The last bar of the verse fills, the bridge starts on a crash and moves to the ride.
    expect(toms(drumsOf(play[7])!)).toBe(true);
    expect(play[7].commit!.plan.fill).toEqual({ from: expect.any(Number), to: 4 });
    expect(drumsOf(play[8])!.some((e) => e.note === DRUM.crash)).toBe(true);
    expect(drumsOf(play[8])!.some((e) => e.note === DRUM.ride)).toBe(true);
    // The final hit is on top of her last fill.
    expect(drumsOf(play[11])!.some((e) => e.start === 4 && e.note === DRUM.crash)).toBe(true);
    // Bar one is asked for during the count-in, with nothing heard yet; later bars carry at most eight.
    expect(asked[0].bars).toHaveLength(0);
    expect(asked[0].new_section).toBe(true);
    expect(Math.max(...asked.map((a) => a.bars.length))).toBe(8);
    expect(asked.filter((a) => a.new_section)).toHaveLength(2);

    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("offline"))));
    const file = checkSession(JSON.parse(JSON.stringify(rec.finish(engine))));
    const player = new SessionPlayer(file);
    for (const want of file.bars) expect(summarizeBar(player.engine.nextBar()!).hash).toBe(want.hash);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("follows a level change and a fill decided after the bar was asked for", async () => {
    serve();
    const { engine } = band({ loop: true });
    for (let i = 0; i < 4; i++) engine.nextBar(), await flush();
    engine.submit([{ move: "fire_stinger", stinger: "fill", reason: "" }], "test");
    const filled = engine.nextBar()!;
    expect(filled.stingers).toContain("fill");
    expect(toms(drumsOf(filled)!)).toBe(true);
    await flush();
    engine.submit([{ move: "set_intensity", value: 1, reason: "" }], "test");
    const levels = new Set<number>();
    for (let i = 0; i < 6; i++) {
      const p = engine.nextBar()!;
      levels.add(p.level);
      const snare = drumsOf(p)!.find((e) => e.note === DRUM.snare)!;
      expect(snare.vel, `bar ${p.bar}`).toBe(100 + p.level);
      await flush();
    }
    expect(levels.has(3)).toBe(true);
  });

  it("gives way to the rule-based June when the feel changed, the server failed or she is switched off", async () => {
    serve();
    const a = band({ loop: true });
    for (let i = 0; i < 3; i++) a.engine.nextBar(), await flush();
    a.engine.submit([{ move: "change_feel", feel: "half_time", reason: "" }], "test");
    const changed = a.engine.nextBar()!;
    expect(changed.feel).toBe("half_time");
    expect(drumsOf(changed)).toBeNull();
    expect(changed.events.some((e) => e.part === "drums")).toBe(true);
    await flush();
    expect(drumsOf(a.engine.nextBar()!)).not.toBeNull();

    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 502 })));
    const b = band({ loop: true });
    for (let i = 0; i < 3; i++) expect(b.engine.nextBar()!.commit!.notes?.drums).toBeUndefined(), await flush();
    expect(b.june.stats.lastError).toBe("HTTP 502");

    const asked = serve();
    const c = band({ loop: true, config: { enabled: false } });
    for (let i = 0; i < 3; i++) c.engine.nextBar(), await flush();
    expect(asked).toHaveLength(0);
  });

  /** Play a song through, recording it; `at` changes something once a bar has been prepared. */
  async function record(opts: Parameters<typeof band>[0], at: (bar: number, engine: Engine) => void = () => {}) {
    const { engine, june } = band(opts);
    const on = opts?.musicians === false ? {} : { musicians: { version: MUSICIANS_VERSION } };
    const rec = new SessionRecorder({ chart: CHART, genre: "funk", swing: null, band: engine.band, seed: 7, countIn: 1, config: { loop: false }, leader: "none", everyBars: 4, ...on });
    const plans: BarPlan[] = [];
    for (let p = engine.nextBar(); p; p = engine.nextBar()) {
      plans.push(p);
      rec.bar(p);
      await flush();
      at(p.bar, engine);
    }
    return { plans, june, file: checkSession(JSON.parse(JSON.stringify(rec.finish(engine)))) };
  }
  const replayed = (file: ReturnType<typeof checkSession>) => {
    const player = new SessionPlayer(file);
    return file.bars.map(() => summarizeBar(player.nextBar()!).hash);
  };

  it("plays with the musicians' policies off too, and replays offline note for note", async () => {
    serve();
    const { june, plans, file } = await record({ musicians: false });
    expect(june.stats).toMatchObject({ hits: 12, fallbacks: 0 });
    expect(plans.every((p) => !p.commit)).toBe(true);
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("offline"))));
    expect(replayed(file)).toEqual(file.bars.map((b) => b.hash));
    // Without her notes the same bars come out differently, so the check above means something.
    expect(replayed({ ...file, bars: file.bars.map(({ external: _, ...b }) => b) })).not.toEqual(file.bars.map((b) => b.hash));
    expect(() => checkSession({ ...file, bars: [{ ...file.bars[1], external: { drums: {} } }] })).toThrow("bar 1");
  });

  it("replays note for note when the policies are switched off and on again on the way", async () => {
    serve();
    for (const start of [true, false]) {
      const { plans, june, file } = await record({ musicians: start }, (bar, engine) => {
        if (bar === 3) engine.setMusicians(!start);
        if (bar === 8) engine.setMusicians(start);
      });
      expect(june.stats).toMatchObject({ hits: 12, fallbacks: 0 });
      expect(new Set(plans.slice(1).map((p) => !!p.commit))).toEqual(new Set([true, false]));
      expect(replayed(file)).toEqual(file.bars.map((b) => b.hash));
    }
  });

  it("plays the crash and the fill the arrangement asked for even when the server's notes don't have them", async () => {
    // Every version comes back as the plain groove: no crash, and no fill to leave room for.
    serve((b) => ({ versions: b.versions.map((a) => ({ events: answer({ ...a, fill: 0, crash: false }).events, fill: null })) }));
    const { engine } = band();
    const plans: BarPlan[] = [];
    for (let p = engine.nextBar(); p; p = engine.nextBar()) plans.push(p), await flush();
    const last = plans[8];
    expect(last.stingers).toContain("fill");
    expect(drumsOf(last), "a fill she didn't play is the rule-based June's").toBeNull();
    expect(last.commit!.plan.fill).toBeTruthy();
    expect(plans[9].stingers).toContain("crash");
    expect(drumsOf(plans[9])!.some((e) => e.start === 0 && e.note === DRUM.crash)).toBe(true);
  });

  const TWO: ChartJSON = { ...CHART, sections: [{ ...CHART.sections[0], swing: 0.1 }, { ...CHART.sections[1], swing: 0.5, cymbal: "ride" }] };
  const jump = (engine: Engine) => engine.submit([{ move: "jump_to_section", section: "bridge", reason: "" }], "test");

  it("prepares for a jump that is waiting for its phrase, with that section's cymbal and swing", async () => {
    const asked = serve();
    const { engine } = band({ chart: TWO, loop: true });
    for (let i = 0; i < 4; i++) engine.nextBar(), await flush();
    jump(engine);
    const plans: BarPlan[] = [];
    while (plans.at(-1)?.section !== "bridge" && plans.length < 8) plans.push(engine.nextBar()!), await flush();
    const landed = plans.at(-1)!;
    expect(landed).toMatchObject({ section: "bridge", barInSection: 0 });
    expect(landed.bar, "before the form would get there").toBeLessThan(9);
    const ask = asked[landed.bar - 1];
    expect(ask).toMatchObject({ new_section: true, swing: { amount: 0.5 } });
    expect(ask.versions[0].cymbal).toBe("ride");
    expect(ask.bars.at(-1)!.swing).toBe(0.1);
    expect(drumsOf(landed)!.some((e) => e.note === DRUM.ride)).toBe(true);
  });

  it("doesn't play a bar prepared for another section, genre or style", async () => {
    for (const [change, holds] of [
      // Into another section she goes on with her groove for a bar, without the fill she had ready: the rules' drummer would be a stranger for one bar.
      [(e: Engine) => jump(e), true],
      [(e: Engine) => e.setGenre(getGenre("jazz")), false],
      [(_: Engine, c: Partial<NeuralDrumsConfig>) => (c.style = "METAL"), false],
    ] as [(e: Engine, c: Partial<NeuralDrumsConfig>) => void, boolean][]) {
      serve();
      const config: { style: NeuralDrumsConfig["style"] } = { style: "AUTO" };
      const june = new NeuralDrumsRealizer(() => ({ enabled: true, ...config }));
      const engine = new Engine(loadChart(TWO), { seed: 7, genre: getGenre("funk"), countIn: 1, config: { loop: true }, musicians: { version: MUSICIANS_VERSION }, realizers: { drums: june.realizer }, onBarCommitted: june.onBarCommitted });
      // Bar 4 ends the first phrase: a jump asked for now lands on the very next bar.
      for (let i = 0; i < 5; i++) engine.nextBar(), await flush();
      change(engine, config);
      const got = drumsOf(engine.nextBar()!);
      if (holds) expect(toms(got!)).toBe(false);
      else expect(got).toBeNull();
      expect(june.stats.held).toBe(holds ? 1 : 0);
      await flush();
      expect(drumsOf(engine.nextBar()!)).not.toBeNull();
    }
  });

  it("rides out a short stall on her last groove, with the fill and the crash the song asks for, and replays it", async () => {
    let down = false;
    vi.stubGlobal("fetch", vi.fn(async (_: string, init?: RequestInit) => {
      if (down) throw new Error("connection lost");
      return new Response(JSON.stringify({ versions: (JSON.parse(String(init?.body)) as Body).versions.map(answer) }));
    }));
    const { engine, june } = band();
    const rec = new SessionRecorder({ chart: CHART, genre: "funk", swing: null, band: engine.band, seed: 7, countIn: 1, config: { loop: false }, leader: "none", everyBars: 4, musicians: { version: MUSICIANS_VERSION } });
    const plans: BarPlan[] = [];
    for (let p = engine.nextBar(); p; p = engine.nextBar()) {
      plans.push(p);
      rec.bar(p);
      // Each bar is asked for while the one before it is prepared: bar 7 on never come.
      down = p.bar >= 5;
      await flush();
    }
    const neural = plans.slice(1).map((p) => drumsOf(p) !== null);
    // Bars 1–6 as asked, three held, then the rules until the end.
    expect(neural).toEqual([...Array(9).fill(true), ...Array(3).fill(false)]);
    expect(june.stats).toMatchObject({ hits: 6, held: 3, fallbacks: 3 });
    // Bar 8 ends the verse and bar 9 opens the bridge: held, they still have what the arrangement puts there.
    expect(toms(drumsOf(plans[8])!)).toBe(true);
    expect(drumsOf(plans[9])!.some((e) => e.note === DRUM.crash)).toBe(true);
    const file = checkSession(JSON.parse(JSON.stringify(rec.finish(engine))));
    const player = new SessionPlayer(file);
    for (const want of file.bars) expect(summarizeBar(player.nextBar()!).hash).toBe(want.hash);
  });

  it("drops an answer that comes after its bar, after stop, or not at all", async () => {
    const waiting: (() => void)[] = [];
    vi.stubGlobal("fetch", vi.fn((_: string, init?: RequestInit) => new Promise((ok, no) => {
      const b = JSON.parse(String(init?.body)) as Body;
      init?.signal?.addEventListener("abort", () => no(new DOMException("aborted", "AbortError")));
      waiting.push(() => ok(new Response(JSON.stringify({ versions: b.versions.map(answer) }))));
    })));
    const a = band({ loop: true });
    a.engine.nextBar(), await flush();
    expect(drumsOf(a.engine.nextBar()!), "not there yet").toBeNull();
    await flush();
    waiting[0](), await flush();
    expect(drumsOf(a.engine.nextBar()!), "the last bar's answer isn't this bar's").toBeNull();
    await flush();
    a.june.stop();
    waiting.forEach((w) => w());
    await flush();
    expect(drumsOf(a.engine.nextBar()!), "stopped").toBeNull();

    vi.useFakeTimers();
    try {
      const b = band({ loop: true });
      b.engine.nextBar();
      await vi.advanceTimersByTimeAsync(1500);
      expect(b.june.stats.lastError).toBe("too slow");
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks for nothing in another meter or without drums in the band", async () => {
    const asked = serve();
    const waltz = band({ loop: true, chart: { ...CHART, time_sig: "3/4" } });
    for (let i = 0; i < 4; i++) expect(waltz.engine.nextBar()!.events.length).toBeGreaterThan(0), await flush();
    const duo = band({ loop: true });
    const { drums: _, ...rest } = duo.engine.band;
    duo.engine.setBand(rest);
    for (let i = 0; i < 4; i++) duo.engine.nextBar(), await flush();
    expect(asked).toHaveLength(0);
  });

  it("catches the player's open beat in her own groove", () => {
    const june = new NeuralDrumsRealizer(() => ({ enabled: true, style: "AUTO" }));
    const events = answer({ level: 2, feel: "normal", cymbal: "hat", fill: 0, crash: false }).events;
    Object.assign(june as object, { prepared: { bar: 5, section: "verse", genre: "funk", asked: "AUTO", ownFill: false, latencyMs: 1, style: "FUNK", versions: [{ ask: { level: 2, feel: "normal", cymbal: "hat", fill: 0, crash: false }, events, fill: null }] } });
    const ctx = { bar: 5, section: "verse", kind: "play", bpb: 4, level: 2, feel: "normal", cymbal: "hat", stingers: [], ending: null, genre: getGenre("funk") } as unknown as Parameters<typeof june.realizer>[0];
    const plan = { reply: { role: "drums", from: 3, to: 4 } } as unknown as NonNullable<Parameters<typeof june.realizer>[2]["plan"]>;
    const got = june.realizer(ctx, {}, { action: "catch", plan })!;
    expect(got.played).toBe("catch");
    expect(got.events.filter((e) => e.note === DRUM.snare && e.start >= 3).map((e) => e.start)).toEqual([3, 3.5, 3.75]);
    expect(got.events.filter((e) => e.start < 3)).toEqual(events.filter((e) => e.start < 3));
    // Asked twice, she plays the same: a draft can be dropped and made again.
    expect(june.realizer(ctx, {}, { action: "catch", plan })).toEqual(got);
  });
});
