// Player features, per bar, and the rolled-up summary the bandleader reads.

import type { Hearing, Observation } from "./musicians";
import { r4 } from "./rand";
import { clamp } from "./types";

/** Pitch of a hit with no pitch to hear (audio input: a muted strum, a slap; ADR-0023). */
export const UNPITCHED = -1;
export const isPitched = (n: { note: number }) => n.note >= 0;

/** A note the player played, in beats relative to its bar. `note` is UNPITCHED for a hit with no pitch. */
export interface PlayedNote {
  start: number;
  dur: number;
  note: number;
  vel: number;
}

export interface BarFeatures {
  noteCount: number;
  /** Attacks (a chord's notes count once) in the bar. */
  attacks: number;
  /** Attacks per beat: a strummed chord is one, however many strings sound. */
  density: number;
  /** 0–1 */
  meanVelocity: number;
  /** Mean MIDI pitch of the pitched notes, null when there are none. */
  register: number | null;
  /** Share of 16th steps with nothing sounding. */
  restRatio: number;
  /** 0–1, how closely this bar repeats one of the previous four. */
  repetition: number;
  /** 0–1, density and velocity combined. The v0 bandleader reacts to this. */
  energy: number;
  /** Onset/pitch-class fingerprint used for repetition. */
  signature: string[];
}

/** Sixteenth notes per beat at which density counts as "full". */
const FULL_DENSITY = 4;

/** Onsets this close to the one before (in beats; about 40 ms at 120 bpm) are one attack: a strum, a chord on the keys. */
export const CHORD_SPREAD = 0.08;

/** Where each attack starts: an onset within CHORD_SPREAD of the previous one joins its attack. */
export function attackStarts(starts: number[]): number[] {
  const out: number[] = [];
  let prev = -Infinity;
  for (const t of [...starts].sort((a, b) => a - b)) {
    if (t - prev > CHORD_SPREAD) out.push(t);
    prev = t;
  }
  return out;
}

export const attacksOf = (starts: number[]): number => attackStarts(starts).length;

/** Energy's two parts: how busy (attacks per beat) and how loud (mean velocity), before they're summed. */
export function energyParts(density: number, meanVelocity: number, noteCount: number): { busy: number; loud: number } {
  if (noteCount === 0) return { busy: 0, loud: 0 };
  return { busy: 0.55 * Math.min(1, density / (FULL_DENSITY * 0.6)), loud: 0.45 * meanVelocity };
}

export function energyOf(density: number, meanVelocity: number, noteCount: number): number {
  const { busy, loud } = energyParts(density, meanVelocity, noteCount);
  return clamp(busy + loud, 0, 1);
}

function jaccard(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const sa = new Set(a);
  const sb = new Set(b);
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter++;
  return inter / (sa.size + sb.size - inter);
}

export function barFeatures(notes: PlayedNote[], beatsPerBar: number, previous: BarFeatures[] = []): BarFeatures {
  const steps = beatsPerBar * 4;
  const onsets = notes.filter((n) => n.start >= 0 && n.start < beatsPerBar);
  const sounding = new Array<boolean>(steps).fill(false);
  for (const n of notes) {
    const a = Math.max(0, Math.floor(n.start * 4 + 1e-9));
    const b = Math.min(steps, Math.ceil((n.start + Math.max(n.dur, 0.25)) * 4 - 1e-9));
    for (let i = a; i < b; i++) sounding[i] = true;
  }
  const noteCount = onsets.length;
  const attacks = attacksOf(onsets.map((n) => n.start));
  const density = attacks / beatsPerBar;
  const meanVelocity = noteCount ? onsets.reduce((s, n) => s + n.vel, 0) / noteCount / 127 : 0;
  const pitched = onsets.filter(isPitched);
  const register = pitched.length ? pitched.reduce((s, n) => s + n.note, 0) / pitched.length : null;
  const restRatio = sounding.filter((x) => !x).length / steps;
  const signature = onsets.map((n) => `${Math.round(n.start * 4)}:${isPitched(n) ? n.note % 12 : "x"}`);
  const repetition = previous.slice(-4).reduce((m, p) => Math.max(m, jaccard(signature, p.signature)), 0);
  return {
    noteCount,
    attacks,
    density,
    meanVelocity,
    register,
    restRatio,
    repetition,
    energy: energyOf(density, meanVelocity, noteCount),
    signature,
  };
}

export interface PlayerSummary {
  bars: number;
  energy: number;
  density: number;
  mean_velocity: number;
  rest_ratio: number;
  repetition: number;
  /** Where they're playing: low (< C4), mid, high (> C6). Null when silent. */
  register: "low" | "mid" | "high" | null;
  /** Energy of the second half of the window vs the first, precomputed so the LLM doesn't do arithmetic. */
  trend: "rising" | "falling" | "steady";
  /** Consecutive silent bars at the end of the window. */
  silent_bars: number;
}

/** Energy change between the window's halves that counts as rising or falling (at sensitivity 1). */
export const TREND = 0.12;

/** The window's energy change, second half against the first (what `trend` reads). */
export function energyDelta(window: BarFeatures[]): number {
  const half = Math.floor(window.length / 2);
  return avg(window.slice(half).map((f) => f.energy)) - avg(window.slice(0, half).map((f) => f.energy));
}

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const r2 = (x: number) => Math.round(x * 100) / 100;

/**
 * Roll a window of bars up for the bandleader. `sensitivity` (1 = as played)
 * scales how much the player's energy counts: below 1 the band hears less
 * energy and needs a bigger change to call it rising or falling.
 */
export function summarize(window: BarFeatures[], sensitivity = 1): PlayerSummary {
  const regs = window.map((f) => f.register).filter((r): r is number => r !== null);
  const reg = regs.length ? avg(regs) : null;
  const delta = energyDelta(window);
  let silent = 0;
  for (let i = window.length - 1; i >= 0 && window[i].noteCount === 0; i--) silent++;
  return {
    bars: window.length,
    energy: r2(clamp(avg(window.map((f) => f.energy)) * sensitivity, 0, 1)),
    density: r2(avg(window.map((f) => f.density))),
    mean_velocity: r2(avg(window.filter((f) => f.noteCount).map((f) => f.meanVelocity))),
    rest_ratio: r2(avg(window.map((f) => f.restRatio))),
    repetition: r2(avg(window.map((f) => f.repetition))),
    register: reg === null ? null : reg < 60 ? "low" : reg > 84 ? "high" : "mid",
    trend: delta > TREND / sensitivity ? "rising" : delta < -TREND / sensitivity ? "falling" : "steady",
    silent_bars: silent,
  };
}

/**
 * How far back (in beats) the tracker keeps what it heard for the musicians; older notes can no longer matter.
 * Covers the harmony window (64 bars) in any meter up to 16 beats a bar.
 */
const KEEP_BEATS = 1024;

interface Heard {
  onset: number;
  /** Null while the note is held. */
  end: number | null;
  note: number;
  vel: number;
  available: number;
  /** The beat the note-off became known; the note's end is not evidence before it. Left out when it was known as it happened. */
  endAvailable?: number;
}

/** Collects live note on/off in absolute beats and cuts them into bars. */
export class NoteTracker implements Hearing {
  private open = new Map<number, { beat: number; vel: number }>();
  private closed: { start: number; end: number; note: number; vel: number }[] = [];
  /**
   * What the musicians (v0.7.1) hear, kept apart from `closed` so reading a
   * bar for the conductor, which drops what it has read, never takes notes
   * away from the policies, and reading for the policies never takes any away
   * from the conductor.
   */
  private log: Heard[] = [];
  private logOpen = new Map<number, Heard>();

  /** `available`: the beat the note became known to the band, when later than its onset (a late pitch estimate). */
  noteOn(beat: number, note: number, vel: number, available: number = beat): void {
    if (this.open.has(note)) this.noteOff(beat, note);
    this.open.set(note, { beat, vel });
    const h: Heard = { onset: beat, end: null, note, vel, available: Math.max(available, beat) };
    this.log.push(h);
    this.logOpen.set(note, h);
    // Prune on the oldest onset, so a note whose note-off never came (a stuck key) can't stop the pruning; a note
    // held longer than the window is dropped too, as it can no longer matter.
    if (this.log.length > 64 && this.log[0].onset < beat - KEEP_BEATS) this.log = this.log.filter((x) => (x.end ?? x.onset) >= beat - KEEP_BEATS);
  }

  /** `available`: the beat the release became known to the band, when later than the release itself (a late detection). */
  noteOff(beat: number, note: number, available: number = beat): void {
    const o = this.open.get(note);
    if (!o) return;
    this.open.delete(note);
    this.closed.push({ start: o.beat, end: Math.max(beat, o.beat), note, vel: o.vel });
    const h = this.logOpen.get(note);
    if (h) {
      h.end = Math.max(beat, o.beat);
      if (available > h.end) h.endAvailable = available;
    }
    this.logOpen.delete(note);
  }

  /** Notes overlapping [barStart, barStart + beatsPerBar), relative to barStart. Held notes run to the bar end. */
  bar(barStart: number, beatsPerBar: number): PlayedNote[] {
    const end = barStart + beatsPerBar;
    const out: PlayedNote[] = [];
    for (const n of this.closed) if (n.end > barStart && n.start < end) out.push({ start: n.start - barStart, dur: n.end - n.start, note: n.note, vel: n.vel });
    for (const [note, o] of this.open) if (o.beat < end) out.push({ start: o.beat - barStart, dur: end - o.beat, note, vel: o.vel });
    // Drop what can no longer matter.
    this.closed = this.closed.filter((n) => n.end > barStart);
    return out;
  }

  /**
   * What the player played that the band could know by beat `cutoff`: notes
   * that began at or after `since` and were available by the cutoff, in onset
   * order. A note still held at the cutoff is clipped there, whether or not its
   * note-off is already known (a simulator hands over a whole bar at once) or
   * only became known after it; a note that begins or becomes available after
   * the cutoff is not evidence yet.
   * Reads only; the conductor's bars are not touched.
   */
  observe(cutoff: number, since: number = -Infinity): Observation[] {
    // Everything is compared on the grid a session file keeps its beats on (a ten-thousandth), so a note that reaches the band a hair
    // after the cutoff, but rounds to it, is heard live exactly as it is from the file the replay reads.
    const at = r4(cutoff);
    const from = r4(since);
    const out: Observation[] = [];
    for (const h of this.log) {
      const onset = r4(h.onset);
      const available = r4(h.available);
      if (onset > at || available > at || onset < from) continue;
      const end = h.end !== null && r4(h.endAvailable ?? -Infinity) <= at ? r4(h.end) : Infinity;
      out.push({ id: `${onset}:${h.note}`, onset, available, note: h.note, vel: h.vel, dur: r4(Math.max(0, Math.min(end, at) - onset)) });
    }
    return out.sort((a, b) => a.onset - b.onset || a.note - b.note);
  }
}
