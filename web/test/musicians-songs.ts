// Whole-song runs for the musician-policy tests (v0.7.1). The same scenarios
// produced the golden hashes in fixtures/musicians-baseline.json from the
// v0.7 engine, before role memory moved out of the generator.

import { defaultBand, type Band } from "../src/core/band";
import { loadChart, type ChartJSON } from "../src/core/chart";
import { Engine, type BarPlan, type Cue, type EngineOptions } from "../src/core/engine";
import { getGenre } from "../src/core/genres";
import { MUSICIANS_VERSION } from "../src/core/musicians";
import { hash } from "../src/core/rand";
import { barHash } from "../src/core/session";
import type { Part } from "../src/core/types";
import bluesJson from "../public/charts/blues-in-a.json";
import lateSetJson from "../public/charts/late-set.json";
import nightShiftJson from "../public/charts/night-shift.json";

export const CHARTS = { funk: nightShiftJson, "blues-rock": bluesJson, jazz: lateSetJson } as Record<string, ChartJSON>;

/** What happens after a bar has been prepared: cues, moves, a band turn. */
export type Step = { cue: Cue } | { moves: unknown[] } | { trade: boolean } | { solo: Part; bars: number } | { musicians: boolean | number } | { substitutions: boolean };

export interface SongSpec {
  name: string;
  genre: "funk" | "blues-rock" | "jazz";
  seed: number;
  /** A lineup id from the genre pack, a list of parts, or the genre's default band. */
  lineup?: string | Part[];
  countIn?: number;
  /** Steps by the bar that has just been prepared. */
  steps?: Record<number, Step[]>;
}

const ALL: Part[] = ["drums", "bass", "chords", "guitar", "pad", "percussion"];

export const SONGS: SongSpec[] = [
  { name: "funk default, count-in, build and break", genre: "funk", seed: 1, countIn: 1, steps: { 6: [{ cue: "build" }], 12: [{ cue: "drums_break" }], 30: [{ cue: "end_song" }] } },
  { name: "funk trio", genre: "funk", seed: 7, lineup: "trio", steps: { 9: [{ cue: "next_section" }], 20: [{ cue: "one_more" }] } },
  { name: "funk big band, trading", genre: "funk", seed: 3, lineup: "big", steps: { 5: [{ trade: true }], 7: [{ solo: "chords", bars: 2 }], 13: [{ solo: "drums", bars: 2 }], 21: [{ solo: "bass", bars: 2 }], 26: [{ trade: false }] } },
  { name: "funk drums out, stinger alone", genre: "funk", seed: 4, steps: { 3: [{ moves: [{ move: "drop_layer", part: "drums", reason: "" }] }], 8: [{ moves: [{ move: "fire_stinger", stinger: "crash", reason: "" }] }], 14: [{ cue: "drums_only" }] } },
  { name: "funk drums, bass and keys only", genre: "funk", seed: 11, lineup: ["drums", "bass", "chords"] },
  { name: "blues rock default", genre: "blues-rock", seed: 2, countIn: 2, steps: { 8: [{ cue: "take_down" }], 25: [{ cue: "end_song" }] } },
  { name: "blues rock trio, no keys", genre: "blues-rock", seed: 5, lineup: "trio", steps: { 10: [{ cue: "build" }], 16: [{ cue: "drums_break" }] } },
  { name: "blues rock soul band", genre: "blues-rock", seed: 9, lineup: "soul", steps: { 4: [{ trade: true }], 6: [{ solo: "guitar", bars: 2 }], 22: [{ trade: false }] } },
  { name: "jazz default", genre: "jazz", seed: 1, countIn: 1, steps: { 10: [{ cue: "build" }], 40: [{ cue: "end_song" }] } },
  { name: "jazz quartet", genre: "jazz", seed: 6, lineup: "quartet", steps: { 7: [{ cue: "take_down" }], 18: [{ cue: "next_section" }] } },
  { name: "funk, all six roles", genre: "funk", seed: 13, lineup: ALL, countIn: 1, steps: { 6: [{ cue: "build" }], 14: [{ cue: "drums_break" }], 33: [{ cue: "end_song" }] } },
  { name: "blues rock, all six roles", genre: "blues-rock", seed: 14, lineup: ALL, steps: { 9: [{ cue: "take_down" }], 21: [{ cue: "end_song" }] } },
  { name: "jazz, all six roles", genre: "jazz", seed: 15, lineup: ALL, steps: { 8: [{ cue: "build" }], 20: [{ cue: "drums_only" }] } },
  { name: "jazz ballad, trading", genre: "jazz", seed: 8, lineup: "ballad", steps: { 6: [{ trade: true }], 8: [{ solo: "chords", bars: 2 }], 30: [{ trade: false }] } },
];

export function bandFor(spec: SongSpec): Band {
  const g = getGenre(spec.genre);
  if (Array.isArray(spec.lineup)) return defaultBand(spec.lineup);
  if (spec.lineup) return g.lineups.find((l) => l.id === spec.lineup)!.band;
  return g.band;
}

export function engineFor(spec: SongSpec, extra: Partial<EngineOptions> = {}): Engine {
  return new Engine(loadChart(CHARTS[spec.genre]), {
    seed: spec.seed,
    genre: getGenre(spec.genre),
    band: bandFor(spec),
    countIn: spec.countIn ?? 0,
    ...extra,
  });
}

/** Apply a song's steps once bar `bar` has been prepared. */
export function applySteps(e: Engine, spec: SongSpec, bar: number): void {
  for (const s of spec.steps?.[bar] ?? []) {
    if ("cue" in s) e.cue(s.cue);
    else if ("moves" in s) e.submit(s.moves, "test");
    else if ("trade" in s) e.setTrading(s.trade);
    else if ("musicians" in s) e.setMusicians(s.musicians !== false, typeof s.musicians === "number" ? s.musicians : MUSICIANS_VERSION);
    else if ("substitutions" in s) e.setSubstitutions(s.substitutions);
    else
      e.setSolo({
        part: s.solo,
        from: bar + 1,
        bars: s.bars,
        motif: [0, 1, 2, 3.5, 4.5, 6].map((t, i) => ({ start: t, dur: 0.4, note: 60 + [0, 4, 7, 5, 2, 0][i], vel: 90 })),
      });
  }
}

/** Play a whole song to its ending (or `maxBars`), returning every bar's plan. */
export function playSong(spec: SongSpec, extra: Partial<EngineOptions> = {}, maxBars = 120): { engine: Engine; plans: BarPlan[] } {
  const engine = engineFor(spec, extra);
  const plans: BarPlan[] = [];
  for (let b = 0; b < maxBars; b++) {
    const p = engine.nextBar();
    if (!p) break;
    plans.push(p);
    applySteps(engine, spec, b);
  }
  return { engine, plans };
}

/**
 * A bar's plan without what only the musicians add: the commit record and (from
 * policy version 3) the performed slots, which the golden hashes, made before
 * the band could change its harmony, don't have. Every other field, events in order.
 */
export function planWithoutCommit(p: BarPlan): Omit<BarPlan, "commit" | "slots" | "referenceSlots"> {
  const { commit: _commit, slots: _slots, referenceSlots: _reference, ...rest } = p;
  return rest;
}

/**
 * Numbers to a millionth: the last digit of a float can differ between an arm64
 * and an x64 machine (the ending's timings, for one), and the golden hashes must
 * read the same on both.
 */
const steady = (_key: string, v: unknown): unknown => (typeof v === "number" ? Math.round(v * 1e6) / 1e6 : v);

/** "noteHash:planHash" per bar: the output hash, then a hash of the whole plan (events in order, moves, chords). */
export function barHashes(plans: BarPlan[]): string[] {
  return plans.map((p) => `${barHash(p.events)}:${hash(JSON.stringify(planWithoutCommit(p), steady)).toString(16).padStart(8, "0")}`);
}
