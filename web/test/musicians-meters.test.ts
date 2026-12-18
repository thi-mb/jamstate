// v0.7.1: the musicians in other meters. What the policies decide is counted in beats of a bar (the last beat is the one a call leaves open,
// a slot is half a bar, the cutoff is one beat and a lookahead before the bar), so a bar of three, five or seven is the same band
// at another length. Each meter plays a call and answer, a shared comping bar and a split bar through the engine the page runs, and
// is recorded and played back.
import { describe, expect, it } from "vitest";
import { defaultBand } from "../src/core/band";
import { loadChart, type ChartJSON } from "../src/core/chart";
import { GHOST_VEL } from "../src/core/comping";
import { DEFAULT_LOOKAHEAD, Engine, type BarPlan } from "../src/core/engine";
import { NoteTracker } from "../src/core/features";
import { getGenre } from "../src/core/genres";
import { MUSICIANS_VERSION } from "../src/core/musicians";
import { r4 } from "../src/core/rand";
import { buildRecap } from "../src/core/recap";
import { replaySession, SessionPlayer, SessionRecorder, type SessionFile } from "../src/core/session";
import { shownReason } from "../src/core/shown";
import { parseChord } from "../src/core/theory";
import type { NoteEvent, Part } from "../src/core/types";
import { barHashes } from "./musicians-songs";

const METERS = [3, 5, 7];
const GENRES = ["funk", "jazz"] as const;
const BPM = 112;
const TRIO: Part[] = ["drums", "bass", "chords"];
const SIX: Part[] = ["drums", "bass", "chords", "guitar", "pad", "percussion"];
const WORD = ["one", "two", "three", "four", "five", "six", "seven"];

const chartFor = (n: number, genre: string, split = false): ChartJSON => ({
  version: "0.2", title: `${n}/4 ${genre}${split ? " split" : ""}`, bpm: BPM, time_sig: `${n}/4`, key: "A minor", genre, phrase_bars: 4,
  sections: [{ name: "A", bars: 4, chords: split ? ["Am7 D7", "Dm7 G7/B", "Am7 E7", "Am7 D7/F#"] : ["Am7", "D7", "Am7", "E7"] }],
  form: ["A"],
});

/**
 * The two-bar figure that leaves its last beat open on the second bar, in a bar of `n`: where in the bar its attacks fall.
 * (Its first bar plays into the last beat; its second leaves it.)
 */
const figure = (n: number): number[][] => {
  const body = [0, 0.75, 1.25, 1.5, 2, 2.75, 3.5, 4.25, 4.75, 5.5].filter((at) => at <= n - 1.25);
  return [[...body, n - 0.75], body];
};
const FIRST_BAR = 4;
const riffFrom = (n: number) => (bar: number): number[] | null => (bar >= FIRST_BAR ? figure(n)[(bar - FIRST_BAR) % 2] : null);
const pitch = (at: number) => 60 + Math.round(at * 4);

interface Hit {
  at: number;
  /** The beat, from the first bar, the band can first know of the attack, when later than the attack. */
  heard?: number;
}

interface Take {
  engine: Engine;
  plans: BarPlan[];
  file: SessionFile;
}

function take(o: { n: number; genre: string; lineup?: Part[]; split?: boolean; bars?: number; player?: ((bar: number) => (number | Hit)[] | null) | null; version?: number | null }): Take {
  const { n, genre } = o;
  const raw = chartFor(n, genre, o.split);
  const version = o.version === undefined ? MUSICIANS_VERSION : o.version;
  const engine = new Engine(loadChart(raw), { seed: 5, genre: getGenre(genre), config: { loop: true }, countIn: 0, band: defaultBand(o.lineup ?? TRIO), ...(version !== null ? { musicians: { version } } : {}) });
  const rec = new SessionRecorder({ chart: raw, genre, swing: null, band: engine.band, seed: 5, countIn: 0, config: { loop: true }, leader: "none", everyBars: 1, ...(version !== null ? { musicians: { version } } : {}) });
  const tracker = new NoteTracker();
  engine.listenTo(tracker);
  const plans: BarPlan[] = [];
  for (let b = 0; b < (o.bars ?? 24); b++) {
    const plan = engine.nextBar()!;
    plans.push(plan);
    rec.bar(plan);
    for (const raw of o.player?.(plan.bar) ?? []) {
      const h: Hit = typeof raw === "number" ? { at: raw } : raw;
      const onset = plan.bar * n + h.at;
      tracker.noteOn(onset, pitch(h.at), 90, h.heard);
      tracker.noteOff(onset + 0.2, pitch(h.at));
      rec.note(onset, pitch(h.at), 90, h.heard);
      rec.note(onset + 0.2, pitch(h.at), 0);
    }
  }
  return { engine, plans, file: JSON.parse(JSON.stringify(rec.finish(engine))) as SessionFile };
}

const part = (p: BarPlan, role: Part): NoteEvent[] => p.events.filter((e) => e.part === role);
const caught = (plans: BarPlan[]) => plans.filter((p) => p.commit?.played.drums === "catch").map((p) => p.bar);
/** What starts in the last beat of a bar of `n`, from a hair before it (a swung or humanized note leaning in). */
const inLastBeat = (events: NoteEvent[], n: number) => events.filter((e) => e.start >= n - 1 - 0.05 && e.start < n);
const sixteenth = (start: number) => Math.round(start * 4) / 4 + 0;
const stored = (x: unknown) => JSON.parse(JSON.stringify(x));

describe.each(METERS)("a bar of %i beats", (n) => {
  describe.each(GENRES)("%s", (genre) => {
    const call = take({ n, genre, player: riffFrom(n), bars: 32 });

    it("keeps every note inside the bar", () => {
      for (const p of call.plans) for (const e of p.events) expect(e.start, `bar ${p.bar} ${e.part}`).toBeLessThan(n);
      expect(call.plans.every((p) => p.chords.length >= 1)).toBe(true);
    });

    it("answers a figure that leaves its last beat open: the drums catch it, the bass keeps the pocket, the keys leave it exposed", () => {
      const bars = caught(call.plans);
      expect(bars.length).toBeGreaterThanOrEqual(3);
      // From a later pass, not the first; and once a phrase at most.
      expect(bars[0]).toBeGreaterThan(FIRST_BAR + 3);
      for (const bar of bars) {
        const p = call.plans[bar];
        expect(p.commit!.plan.reply, `bar ${bar}`).toEqual({ role: "drums", from: n - 1, to: n });
        expect(p.commit!.played.bass, `bar ${bar}`).toBe("keep");
        expect(part(p, "bass").length, `bar ${bar}`).toBeGreaterThan(0);
        expect(inLastBeat(part(p, "chords"), n), `bar ${bar}`).toEqual([]);
        expect(part(p, "chords").filter((e) => e.start + e.dur > n - 1 + 0.1 && e.start < n - 1 - 0.05), `bar ${bar} ringing into the beat`).toEqual([]);
        // The drummer is playing in it.
        expect(part(p, "drums").some((e) => e.start >= n - 1 - 0.05 && e.start < n), `bar ${bar}`).toBe(true);
        // The reason and the recap name the beat of this meter.
        expect(shownReason(p), `bar ${bar}`).toBe(`Keys left beat ${WORD[n - 1]} to the drums`);
        expect(buildRecap(call.file).bars[bar].reason).toBe(`Keys left beat ${WORD[n - 1]} to the drums`);
      }
      // Where the genre's keys comp in the last beat (funk's do; jazz's, at some lengths, never go there), the same bars without the
      // musicians have them there: the room was made, not already there.
      const v07 = take({ n, genre, player: riffFrom(n), bars: 32, version: null });
      if (genre === "funk") expect(bars.some((bar) => inLastBeat(part(v07.plans[bar], "chords"), n).length > 0)).toBe(true);
    });

    it("hears one short rest as no invitation: a single pass of the figure, then nothing, gets no answer", () => {
      const once = take({ n, genre, player: (bar) => (bar >= FIRST_BAR && bar < FIRST_BAR + 2 ? figure(n)[bar - FIRST_BAR] : null), bars: 32 });
      expect(caught(once.plans)).toEqual([]);
      expect(once.plans.some((p) => p.commit?.plan.reply)).toBe(false);
    });

    it("sets the cutoff one beat and a lookahead before the bar, and a note heard a hair after it is the next bar's to use", () => {
      const first = caught(call.plans)[0];
      expect(call.engine.cutoffFor(first)).toBe(r4(first * n - 1 - (DEFAULT_LOOKAHEAD * BPM) / 60));
      const cutoff = call.engine.cutoffFor(first);
      // Every attack of the bar before has its onset before the cutoff; the band hears them either side of it.
      const heardAround = (delta: number) => (bar: number) => riffFrom(n)(bar)?.map((at): Hit => (bar === first - 1 ? { at, heard: cutoff + delta } : { at })) ?? null;
      const early = take({ n, genre, player: heardAround(-0.001), bars: 32 });
      const late = take({ n, genre, player: heardAround(+0.001), bars: 32 });
      expect((figure(n)[(first - 1 - FIRST_BAR) % 2]).filter((at) => (first - 1) * n + at < cutoff).length).toBeGreaterThan(2);
      expect(caught(early.plans)[0]).toBe(first);
      expect(caught(late.plans)[0]).toBeGreaterThan(first);
      // Bars before the cutoff mattered are the same bars; the first affected one is `first`.
      for (let bar = 0; bar < first; bar++) expect(late.plans[bar].events, `bar ${bar}`).toEqual(early.plans[bar].events);
      expect(late.plans[first].commit!.cutoff).toBe(early.plans[first].commit!.cutoff);
      expect(late.plans[first].commit!.evidence).not.toEqual(early.plans[first].commit!.evidence);
    });

    it("is recorded and played back exactly, again from the player's notes, through a file, and from a seek", async () => {
      expect((await replaySession(call.file)).mismatches).toEqual([]);
      const again = await replaySession(call.file, { compare: {} });
      expect(caught(again.plans)).toEqual(caught(call.plans));
      expect(again.differences).toEqual([]);
      expect((await replaySession(JSON.parse(JSON.stringify(call.file)))).mismatches).toEqual([]);
      for (const k of [2, 7, 9, 14, 19]) {
        const player = new SessionPlayer(call.file);
        player.fastForward(k);
        expect(stored(player.engine.roleMemory), `seek to ${k}`).toEqual(stored(call.plans[k - 1].commit!.memory));
        const rest: BarPlan[] = [];
        for (let b = k; b < call.plans.length; b++) {
          rest.push(player.nextBar()!);
          player.feed((beat) => beat < (b + 1) * n);
        }
        expect(barHashes(rest), `seek to ${k}`).toEqual(barHashes(call.plans.slice(k)));
        expect(rest.map((p) => p.commit!.planHash), `seek to ${k}`).toEqual(call.plans.slice(k).map((p) => p.commit!.planHash));
      }
    });
  });

  describe("the six-piece band's comping bars (funk)", () => {
    const six = take({ n, genre: "funk", lineup: SIX, player: riffFrom(n), bars: 48 });
    const sounded = (events: NoteEvent[]) => new Set(events.filter((e) => e.vel >= GHOST_VEL && e.start >= -0.1 && e.start < n - 0.1).map((e) => sixteenth(e.start)));
    const struck = (events: NoteEvent[]) => new Set(events.filter((e) => e.start >= -0.1 && e.start < n - 0.1).map((e) => sixteenth(e.start)));

    it("settles each sixteenth both keys and guitar attacked to one of them, on every bar of the take", () => {
      const catchBars = new Set(caught(six.plans));
      let shared = 0;
      let both = 0;
      for (const p of six.plans) {
        for (const s of p.commit!.plan.comping ?? []) {
          shared++;
          // (On a catch bar a comper that cleared the last beat is said to have cleared it, whether or not it also gave up a slot.)
          expect(catchBars.has(p.bar) ? ["yield", "clear"] : ["yield"], `bar ${p.bar}`).toContain(p.commit!.played[s.yielded]);
          const mine = part(p, s.owner);
          expect((s.ghost ? struck(mine) : sounded(mine)).has(sixteenth(s.at)), `bar ${p.bar} ${s.kind} ${s.at}`).toBe(true);
          expect(s.at, `bar ${p.bar}`).toBeLessThan(n);
        }
        both += [...sounded(part(p, "chords"))].filter((at) => sounded(part(p, "guitar")).has(at)).length;
      }
      expect(shared).toBeGreaterThan(10);
      expect(both).toBe(0);
    });

    it("leaves the last beat to the drums on every catch bar: keys, guitar and pad are all out of it, and the reason names the three", () => {
      const bars = caught(six.plans);
      expect(bars.length).toBeGreaterThanOrEqual(3);
      for (const bar of bars) {
        const p = six.plans[bar];
        for (const role of ["chords", "guitar"] as Part[]) expect(inLastBeat(part(p, role), n), `bar ${bar} ${role}`).toEqual([]);
        expect(inLastBeat(part(p, "pad"), n), `bar ${bar} pad`).toEqual([]);
        expect(shownReason(p), `bar ${bar}`).toBe(`Keys, guitar and pad left beat ${WORD[n - 1]} to the drums`);
      }
    });

    it("plays back exactly", async () => {
      expect((await replaySession(six.file)).mismatches).toEqual([]);
      expect((await replaySession(six.file, { compare: {} })).differences).toEqual([]);
    });
  });

  describe.each(GENRES)("two chords in a bar, %s", (genre) => {
    const split = take({ n, genre, lineup: genre === "funk" ? SIX : ["drums", "bass", "chords", "guitar", "pad"], split: true, player: riffFrom(n), bars: 24 });
    const written = chartFor(n, genre, true).sections[0].chords;

    it("plays each chord for half the bar, and the bass takes the first chord of the bar on its downbeat", () => {
      for (const p of split.plans) {
        const [a, b] = written[p.bar % 4].split(" ");
        expect(p.slots!.map((s) => s.chord), `bar ${p.bar}`).toEqual([a, b]);
        expect(p.slots!.map((s) => s.dur), `bar ${p.bar}`).toEqual([n / 2, n / 2]);
        expect(p.slots![0].start + p.slots![0].dur).toBe(p.slots![1].start);
        const c = parseChord(a);
        const landing = part(p, "bass").filter((e) => e.start >= -0.1 && e.start < 1).sort((x, y) => x.start - y.start)[0];
        expect(landing.note % 12, `bar ${p.bar}`).toBe((c.bass ?? c.root) % 12);
      }
    });

    // The second chord of a bar of three, five or seven starts between beats. The jazz walker (and the funk bass at five) takes it on the beat
    // it reaches, which is not always its root; that is the v0.7 generator's line, which the musicians keep rather than change: the bass is
    // the v0.7 bass in every bar the chart writes no explicit bass note for.
    it("keeps the v0.7 bass where the chart names no bass note, and honours the explicit one where it does", () => {
      const off = take({ n, genre, lineup: genre === "funk" ? SIX : ["drums", "bass", "chords", "guitar", "pad"], split: true, player: riffFrom(n), bars: 24, version: null });
      const line = (p: BarPlan) => part(p, "bass").map((e) => [e.note, sixteenth(e.start)]);
      for (const p of split.plans) {
        const slash = p.slots!.some((s) => parseChord(s.chord).bass !== undefined);
        if (!slash) expect(line(p), `bar ${p.bar}`).toEqual(line(off.plans[p.bar]));
      }
      // Where the chart writes a bass note (a slash chord), funk's bass plays it in that half bar. (Jazz's walker is v0.7's, above.)
      if (genre === "funk") {
        let slashes = 0;
        for (const p of split.plans) {
          for (const slot of p.slots!) {
            const c = parseChord(slot.chord);
            if (c.bass === undefined) continue;
            slashes++;
            expect(part(p, "bass").some((e) => e.start >= slot.start - 0.05 && e.start < slot.start + slot.dur && e.note % 12 === c.bass! % 12), `bar ${p.bar} ${slot.chord}`).toBe(true);
          }
        }
        expect(slashes).toBeGreaterThan(8);
      }
    });

    it("plays back exactly", async () => {
      expect((await replaySession(split.file)).mismatches).toEqual([]);
      const again = await replaySession(split.file, { compare: {} });
      expect(again.differences).toEqual([]);
      for (const k of [3, 9, 15]) {
        const player = new SessionPlayer(split.file);
        player.fastForward(k);
        expect(stored(player.engine.roleMemory), `seek to ${k}`).toEqual(stored(split.plans[k - 1].commit!.memory));
      }
    });
  });
});
