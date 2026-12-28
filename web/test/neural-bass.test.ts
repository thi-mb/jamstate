// Neural Dom (bass) wired into PR #43's Ensemble / realizeRole seam:
// - pure draft realization + automatic fallback on cold-start or chord-root mismatch
// - Stage mute/solo awareness (silenced parts excluded from Dom's Band Encoder input)
// - cutoff-gated player observations + multi-chord target_slots
// - collision-safe kick alignment (`action === "align"`)
// - exact offline replay & seek via CommitRecord.notes (zero GPU server required)
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadChart, type ChartJSON } from "../src/core/chart";
import { Engine, type BarPlan } from "../src/core/engine";
import { NoteTracker } from "../src/core/features";
import { getGenre } from "../src/core/genres";
import { MUSICIANS_VERSION } from "../src/core/musicians";
import { alignNeuralToKick, NeuralBassRealizer, type NeuralBassConfig } from "../src/core/neural-bass";
import { checkSession, replaySession, SessionPlayer, SessionRecorder, summarizeBar } from "../src/core/session";
import type { NoteEvent } from "../src/core/types";

const FUNK_CHART: ChartJSON = {
  title: "Neural Funk Test",
  genre: "funk",
  bpm: 112,
  key: "Fm",
  time_sig: "4/4",
  phrase_bars: 4,
  count_in: 1,
  sections: [
    {
      name: "verse",
      bars: 8,
      intensity: 0.55,
      chords: ["Fm", "Fm", "Db", "Eb", "Fm", "Db Eb", "Bbm", "C7"],
    },
  ],
  form: ["verse"],
};

const flushAsync = async () => {
  for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
};

function makeConfig(overrides: Partial<NeuralBassConfig> = {}): NeuralBassConfig {
  return {
    enabled: true,
    style: "FUNK",
    movement: "AUTO",
    endpoint: "/api/relay/bass/generate",
    ...overrides,
  };
}

describe("NeuralBassRealizer on PR #43 Ensemble seam", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("plays through Ensemble, skips count-in cold-start, respects Stage mutes, and records exact offline replay", async () => {
    const requests: Array<{
      bars: Array<{ chord: string; events: NoteEvent[] }>;
      target_chord: string;
      target_slots?: Array<{ start: number; dur: number; symbol: string }>;
      has_drums?: boolean;
      section_change?: boolean;
      phrase_turnaround?: boolean;
      drums_changed?: boolean;
      level_delta?: number;
    }> = [];

    // Distinct, recognizable neural bass notes per bar so we can assert exact replay & memory handoff
    const neuralByCall: NoteEvent[][] = [
      [{ start: 0, dur: 0.45, note: 41, vel: 102, part: "bass" }, { start: 1.5, dur: 0.4, note: 48, vel: 95, part: "bass" }, { start: 3.5, dur: 0.4, note: 40, vel: 90, part: "bass" }],
      [{ start: 0, dur: 0.45, note: 37, vel: 100, part: "bass" }, { start: 2.0, dur: 0.45, note: 44, vel: 94, part: "bass" }],
      [{ start: 0, dur: 0.45, note: 39, vel: 101, part: "bass" }, { start: 1.0, dur: 0.4, note: 46, vel: 92, part: "bass" }, { start: 3.0, dur: 0.45, note: 43, vel: 88, part: "bass" }],
      [{ start: 0, dur: 0.45, note: 41, vel: 104, part: "bass" }, { start: 2.5, dur: 0.45, note: 44, vel: 91, part: "bass" }],
      [{ start: 0, dur: 0.45, note: 37, vel: 100, part: "bass" }, { start: 2.0, dur: 0.45, note: 39, vel: 96, part: "bass" }],
      [{ start: 0, dur: 0.45, note: 46, vel: 100, part: "bass" }, { start: 2.0, dur: 0.45, note: 41, vel: 93, part: "bass" }],
      [{ start: 0, dur: 0.45, note: 36, vel: 103, part: "bass" }, { start: 3.0, dur: 0.45, note: 43, vel: 95, part: "bass" }],
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        const idx = requests.length;
        requests.push(body);
        const events = neuralByCall[idx % neuralByCall.length];
        return new Response(JSON.stringify({ events, latency_ms: 19.5, style: "FUNK" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    const chart = loadChart(FUNK_CHART);
    const genre = getGenre("funk");
    const neural = new NeuralBassRealizer(() => makeConfig());
    const tracker = new NoteTracker();
    const engine = new Engine(chart, {
      seed: 42,
      genre,
      countIn: chart.countIn,
      musicians: { version: MUSICIANS_VERSION },
      realizers: { bass: neural.realizer },
      onBarCommitted: neural.onBarCommitted,
    });
    engine.listenTo(tracker);

    const rec = new SessionRecorder({
      chart: FUNK_CHART,
      genre: "funk",
      swing: null,
      band: engine.band,
      seed: 42,
      countIn: chart.countIn,
      config: {},
      leader: "none",
      everyBars: 4,
      musicians: { version: MUSICIANS_VERSION },
    });

    const plans: BarPlan[] = [];
    // Bar 0 = count-in, Bars 1..8 = verse (bar 8 is ending)
    for (let b = 0; b < 8; b++) {
      // Mute keys & guitar starting before bar 4 so Dom hears ONLY drums + bass + player on bars 4+
      if (b === 4) engine.setStage(["chords", "guitar"], []);

      // Feed a human player note into tracker before bar 3's cutoff
      if (b === 3) {
        const beat = 2 * 4 + 0.5; // inside bar 2, well before bar 3's cutoff
        tracker.noteOn(beat, 65, 96, beat);
        tracker.noteOff(beat + 0.5, 65, beat + 0.5);
        rec.note(beat, 65, 96);
        rec.note(beat + 0.5, 65, 0);
      }

      const plan = engine.nextBar();
      expect(plan).not.toBeNull();
      plans.push(plan!);
      rec.bar(plan!);
      await flushAsync();
    }

    // Count-in (bar 0) did not prefetch; bar 1 prefetched bar 2, so bar 1 is rule-based and bars 2..7 are neural
    expect(plans[0].kind).toBe("count_in");
    expect(plans[1].commit?.notes?.bass).toBeUndefined();
    expect(plans[2].commit?.notes?.bass).toBeDefined();
    expect(neural.stats.hits).toBeGreaterThanOrEqual(5);
    expect(neural.stats.lastStyle).toBe("FUNK");

    // Role memory handed off the last neural MIDI note cleanly (bar 2 ended on note 40)
    expect(plans[2].commit?.memory.bass?.last).toBe(40);

    // Multi-chord bar (bar 6 = "Db Eb") received both target_slots in its prefetch payload!
    const multiSlotReq = requests.find((r) => r.target_slots && r.target_slots.length === 2);
    expect(multiSlotReq).toBeDefined();
    expect(multiSlotReq!.target_slots!.map((s) => s.symbol)).toEqual(["Db", "Eb"]);

    // Phrase turnaround hint fires on bar 3 -> prefetching bar 4 (bar_in_phrase 3 of 4)
    expect(requests.some((r) => r.phrase_turnaround === true)).toBe(true);
    expect(requests.every((r) => typeof r.has_drums === "boolean")).toBe(true);

    // Player note from bar 2 arrived via PR #43 cutoff-gated observations in bar 3's prefetch
    const reqWithPlayer = requests.find((r) => r.bars.some((bar) => bar.events.some((e) => e.part === "player" && e.note === 65)));
    expect(reqWithPlayer).toBeDefined();

    // Stage mute check: once chords & guitar were muted at bar 4, the latest bar in bar 4's prefetch has ZERO chords/guitar events!
    const bar4Req = requests[3]; // bar 1->req[0], bar 2->req[1], bar 3->req[2], bar 4->req[3]
    const latestBarInReq4 = bar4Req.bars[bar4Req.bars.length - 1];
    expect(latestBarInReq4.events.some((e) => e.part === "chords" || e.part === "guitar")).toBe(false);
    expect(latestBarInReq4.events.some((e) => e.part === "drums" || e.part === "bass")).toBe(true);

    // Exact offline replay with NO fetch / NO GPU server!
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("offline replay must not call fetch"); }));
    const raw = JSON.parse(JSON.stringify(rec.finish(engine)));
    const file = checkSession(raw);

    const replayed = await replaySession(file);
    expect(replayed.mismatches).toEqual([]);
    expect(replayed.plans.length).toBe(plans.length);
    for (let i = 0; i < plans.length; i++) {
      expect(summarizeBar(replayed.plans[i]).hash).toBe(summarizeBar(plans[i]).hash);
    }

    // Seeking mid-song via SessionPlayer reproduces identical bar hashes
    const seeker = new SessionPlayer(file);
    const fast = seeker.fastForward(4);
    expect(fast.length).toBe(4);
    const bar4AfterSeek = seeker.nextBar();
    expect(bar4AfterSeek).not.toBeNull();
    expect(summarizeBar(bar4AfterSeek!).hash).toBe(summarizeBar(plans[4]).hash);

    // Comparison replay ignores saved neural notes and flags the neural bars against rule-based Dom
    const compared = await replaySession(file, { compare: { musicians: MUSICIANS_VERSION } });
    expect(compared.differences.some((d) => d.bar === 2 && d.notes)).toBe(true);

    neural.stop();
  });

  it("falls back transparently on chord-root mismatch (Follow Me pivot) and supports toggling musicians off mid-song", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            events: [{ start: 0, dur: 0.5, note: 41, vel: 100, part: "bass" }],
            latency_ms: 15,
            style: "FUNK",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    const chart = loadChart(FUNK_CHART);
    const neural = new NeuralBassRealizer(() => makeConfig());
    const engine = new Engine(chart, {
      seed: 7,
      genre: getGenre("funk"),
      countIn: 0,
      musicians: { version: MUSICIANS_VERSION },
      realizers: { bass: neural.realizer },
      onBarCommitted: neural.onBarCommitted,
    });

    // Bar 0: rule bootstrap -> prefetches bar 1 for Fm (root 5)
    engine.nextBar();
    await flushAsync();

    // Sudden Follow Me chord pivot to Bbm (root 10) before bar 1 commits -> prefetched Fm must be rejected!
    engine.setLiveChord("Bbm", "C7", "Fm");
    const bar1 = engine.nextBar()!;
    expect(bar1.commit?.notes?.bass).toBeUndefined();
    await flushAsync();

    // Toggle musicians OFF mid-song: must NOT throw, and GrooveGenerator still runs NeuralBassRealizer cleanly!
    expect(() => engine.setMusicians(false)).not.toThrow();
    const bar2 = engine.nextBar()!;
    expect(bar2.commit).toBeUndefined();
    expect(bar2.events.some((e) => e.part === "bass")).toBe(true);
    await flushAsync();

    // Toggle back ON mid-song cleanly
    expect(() => engine.setMusicians(true, MUSICIANS_VERSION)).not.toThrow();
    const bar3 = engine.nextBar()!;
    expect(bar3.commit).toBeDefined();

    neural.stop();
  });

  it("rides out a short stall on what he last played over the same chords, then gives way", async () => {
    const chart = loadChart({ ...FUNK_CHART, sections: [{ name: "verse", bars: 12, intensity: 0.55, chords: ["Fm", "Db"] }] });
    let down = false;
    let n = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      if (down) throw new Error("connection lost");
      return new Response(JSON.stringify({ events: [{ start: 0, dur: 0.5, note: 36 + n++, vel: 100, part: "bass" }], latency_ms: 20, style: "FUNK" }));
    }));
    const dom = new NeuralBassRealizer(() => makeConfig());
    const engine = new Engine(chart, { seed: 3, genre: getGenre("funk"), countIn: 0, musicians: { version: MUSICIANS_VERSION }, realizers: { bass: dom.realizer }, onBarCommitted: dom.onBarCommitted });
    const lines: (number | null)[] = [];
    for (let p = engine.nextBar(); p; p = engine.nextBar()) {
      lines.push(p.commit!.notes?.bass?.[0].note ?? null);
      // Each bar is asked for while the one before it is prepared: bar 5 on never come.
      down = p.bar >= 3;
      await flushAsync();
    }
    // Bar 0 is the rules' (nothing heard yet), 1–4 his; then bars 3, 4 and 3 again, over the chords they were played over.
    expect(lines).toEqual([null, 36, 37, 38, 39, 38, 39, 38, null, null, null, null]);
    expect(dom.stats).toMatchObject({ hits: 4, held: 3 });
  });

  it("replays offline note for note with the musicians' policies off", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ events: [{ start: 0.75, dur: 0.4, note: 43, vel: 99, part: "bass" }], latency_ms: 10, style: "FUNK" }))));
    const chart = loadChart(FUNK_CHART);
    const neural = new NeuralBassRealizer(() => makeConfig());
    const engine = new Engine(chart, { seed: 42, genre: getGenre("funk"), countIn: chart.countIn, realizers: { bass: neural.realizer }, onBarCommitted: neural.onBarCommitted });
    const rec = new SessionRecorder({ chart: FUNK_CHART, genre: "funk", swing: null, band: engine.band, seed: 42, countIn: chart.countIn, config: {}, leader: "none", everyBars: 4 });
    for (let i = 0; i < 8; i++) {
      rec.bar(engine.nextBar()!);
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(neural.stats.hits).toBeGreaterThan(3);
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("offline replay must not call fetch"); }));
    const file = checkSession(JSON.parse(JSON.stringify(rec.finish(engine))));
    expect((await replaySession(file)).mismatches).toEqual([]);
  });

  it("alignNeuralToKick snaps off-grid slips onto June's kick without stacking adjacent 16th notes", () => {
    const events: NoteEvent[] = [
      { start: 0.0, dur: 0.22, note: 41, vel: 100, part: "bass" },
      { start: 0.25, dur: 0.22, note: 41, vel: 90, part: "bass" },
      { start: 1.0833, dur: 0.4, note: 48, vel: 96, part: "bass" }, // 1/12 beat slip from kick at 1.0
      { start: 2.0, dur: 0.4, note: 41, vel: 100, part: "bass" },
    ];
    // Kick at 0.125 sits between 0.0 and 0.25; only the first note can move there safely, second stays put
    // Kick at 1.0 cleanly pulls 1.0833 onto 1.0
    const { events: aligned, changed } = alignNeuralToKick(events, [1.0, 2.0]);
    expect(changed).toBe(true);
    expect(aligned[2].start).toBe(1.0);
    expect(aligned[0].start).toBe(0.0);
    expect(aligned[1].start).toBe(0.25);

    // Adjacent 16th-note collision guard: if notes sit at 0.0 and 0.12, kick at 0.1 must not stack note 0 onto note 1
    const dense: NoteEvent[] = [
      { start: 0.0, dur: 0.1, note: 41, vel: 95, part: "bass" },
      { start: 0.12, dur: 0.1, note: 43, vel: 90, part: "bass" },
    ];
    const safe = alignNeuralToKick(dense, [0.1]);
    expect(safe.events[1].start - safe.events[0].start).toBeGreaterThanOrEqual(0.06);
  });
});
