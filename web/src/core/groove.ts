// The groove generators (mid layer, v0.1). One generator per part role,
// each reading its vocabulary from the genre pack: drums with ghost notes,
// open-hat lifts, fills and ride/hat by section; bass lines that move
// (patterns with degrees and approaches, or walking); comping rhythms with
// voice leading. v0.2 adds rhythm guitar (strummed grips, power chords,
// funk chanks, jazz shells), a pad that holds the harmony, and hand
// percussion. Choices are seeded by the session seed and the place in the
// song, so the same session always plays the same notes.

import type { ChordSlot } from "./chart";
import { isGhost } from "./comping";
import type { BarContext, PartGenerator } from "./engine";
import type { ExternalNotes, Memories, Realizers, RoleAction, RoleDirective, RoleMemory } from "./musicians";
import { drumSteps, placeSteps, type Step } from "./pattern";
import type { CompPack, CompVoicing, DrumLine, DrumLines, Fill, GenrePack, PercLine, PercLines, Variant } from "./genre";
import { pickWeighted, rngFor } from "./rand";
import { bassNote, bassRoot, chordScale, degreeSemis, guideTones, stackVoicing, voiceLead, voicingPcs, type Chord, type VoicingStyle } from "./theory";
import { clamp, type NoteEvent, type Part } from "./types";

/** General MIDI drum map, so MIDI out lands on the right pads in a DAW. */
export const DRUM = {
  kick: 36,
  stick: 37,
  snare: 38,
  clap: 39,
  hat: 42,
  pedalHat: 44,
  openHat: 46,
  tomLo: 45,
  tomMid: 47,
  tomHi: 50,
  crash: 49,
  ride: 51,
  bell: 53,
} as const;

const vel = (v: number) => Math.round(clamp(v, 1, 127));
const EPS = 1e-6;

/** Velocity scale per intensity level, so the same pattern plays softer at level 0. */
const LEVEL_GAIN = [0.76, 0.86, 0.94, 1];

type Rand = () => number;

/** Pick a pattern variant for this bar: phrase-end variants only on a phrase's last bar. */
function choose<T>(list: Variant<T>[], ctx: BarContext, rand: Rand): T {
  const phraseEnd = ctx.barInPhrase === ctx.phraseBars - 1;
  const pool = list.filter((v) => v.phraseEnd === phraseEnd && v.weight > 0);
  const from = pool.length ? pool : list.filter((v) => !v.phraseEnd);
  return pickWeighted(from.length ? from : list, (v) => v.weight, rand()).value;
}

/** The chord slot sounding at beat `t`. */
function slotAt(slots: ChordSlot[], t: number): ChordSlot {
  for (let i = slots.length - 1; i >= 0; i--) if (t >= slots[i].start - EPS) return slots[i];
  return slots[0];
}

/** The slot after the one at beat `t` in this bar, if there is one. */
function slotAfter(slots: ChordSlot[], t: number): ChordSlot | null {
  const i = slots.indexOf(slotAt(slots, t));
  return i + 1 < slots.length ? slots[i + 1] : null;
}

/** The chord after the one at beat `t` (later in this bar, or the next bar's first). */
function chordAfter(slots: ChordSlot[], t: number, next: Chord | null): Chord | null {
  const i = slots.indexOf(slotAt(slots, t));
  return i + 1 < slots.length ? slots[i + 1].chord : next;
}

// ---------- drums ----------

function cymbalNote(c: "hat" | "ride", open: boolean): number {
  if (c === "ride") return open ? DRUM.bell : DRUM.ride;
  return open ? DRUM.openHat : DRUM.hat;
}

const LINE_NOTE: Record<Exclude<DrumLine, "cymbal">, number> = {
  kick: DRUM.kick, snare: DRUM.snare, stick: DRUM.stick, pedal: DRUM.pedalHat, tom_hi: DRUM.tomHi, tom_mid: DRUM.tomMid,
  tom_lo: DRUM.tomLo, crash: DRUM.crash, clap: DRUM.clap,
};
const CHAR_VEL: Record<string, number> = { X: 112, x: 90, o: 90, h: 68, g: 30 };

function drumLinesToEvents(lines: DrumLines, grid: number, beats: number, feel: BarContext["feel"], cymbal: "hat" | "ride", level: number, offset = 0): NoteEvent[] {
  const out: NoteEvent[] = [];
  for (const [line, row] of Object.entries(lines) as [DrumLine, string][]) {
    for (const s of placeSteps(drumSteps(row), grid, beats, feel)) {
      const note = line === "cymbal" ? cymbalNote(cymbal, s.token === "o") : LINE_NOTE[line];
      const ghost = s.token === "g";
      const v = ghost ? CHAR_VEL.g : CHAR_VEL[s.token] * LEVEL_GAIN[level];
      const dur = note === DRUM.openHat ? Math.max(0.25, s.dur) : note === DRUM.crash ? 2 : 0.1;
      out.push({ start: offset + s.start, dur, note, vel: vel(v), part: "drums" });
    }
  }
  return out;
}

const CYMBALS: Set<number> = new Set([DRUM.hat, DRUM.openHat, DRUM.ride, DRUM.bell]);
const FILL_CLEARS: Set<number> = new Set([DRUM.snare, DRUM.stick, DRUM.clap, DRUM.hat, DRUM.openHat, DRUM.ride, DRUM.bell, DRUM.tomHi, DRUM.tomMid, DRUM.tomLo]);

function pickFill(g: GenrePack["drums"], level: number, bpb: number, maxBeats: number, rand: Rand): Fill | null {
  const ok = g.fills.filter((f) => level >= f.minLevel && level <= f.maxLevel && f.beats <= Math.min(bpb, maxBeats));
  if (!ok.length) return null;
  // Longer fills are likelier at higher levels.
  return pickWeighted(ok, (f) => 1 + (f.beats - 1) * (level / 3), rand());
}

/** Replace the end of a bar with a fill. Kicks stay unless the fill has its own. */
export function withFill(events: NoteEvent[], fill: Fill, grid: number, bpb: number, level: number): NoteEvent[] {
  const from = bpb - fill.beats;
  const ownKick = !!fill.lines.kick;
  const kept = events.filter((e) => e.start < from - EPS || !(FILL_CLEARS.has(e.note) || (ownKick && e.note === DRUM.kick)));
  return [...kept, ...drumLinesToEvents(fill.lines, grid, fill.beats, "normal", "hat", Math.max(level, 1), from)];
}

export function crashHit(events: NoteEvent[], level: number): NoteEvent[] {
  const kept = events.filter((e) => !(e.start < EPS && (CYMBALS.has(e.note) || e.note === DRUM.kick)));
  return [...kept, { start: 0, dur: 2, note: DRUM.crash, vel: vel(84 + 10 * level), part: "drums" }, { start: 0, dur: 0.1, note: DRUM.kick, vel: vel(96 + 8 * level), part: "drums" }];
}

/** A snare roll over the bar that builds into the next downbeat. */
export function riser(bpb: number): NoteEvent[] {
  const ev: NoteEvent[] = [];
  for (let t = 0; t < bpb - EPS; t += t < bpb / 2 ? 0.5 : 0.25) ev.push({ start: t, dur: 0.1, note: DRUM.snare, vel: vel(35 + (85 * t) / bpb), part: "drums" });
  return ev;
}

/** A stretch of the bar, in beats, one role plays into and the others leave open. */
export interface Window {
  from: number;
  to: number;
}

/** The snare hits of a catch, from the start of its window: an accent, a lighter hit on the "and", an accent on the sixteenth after. */
const CATCH_HITS: [offset: number, token: "X" | "x"][] = [[0, "X"], [0.5, "x"], [0.75, "X"]];

/** The bar's snare and its stick and clap, taken out of the window and replaced by the catch. The rest of the groove stays. */
export function catchIn(ev: NoteEvent[], w: Window, level: number): NoteEvent[] {
  const kept = ev.filter((e) => !(e.start >= w.from - EPS && e.start < w.to - EPS && (e.note === DRUM.snare || e.note === DRUM.stick || e.note === DRUM.clap)));
  const hits = CATCH_HITS.filter(([o]) => w.from + o < w.to - EPS).map(([o, token]): NoteEvent => ({ start: w.from + o, dur: 0.1, note: DRUM.snare, vel: vel(CHAR_VEL[token] * LEVEL_GAIN[level]), part: "drums" }));
  return [...kept, ...hits];
}

/** The song's last hit, on the downbeat after an ending bar: a crash and kick, with a roll around the kit in the genres that end on one. */
export function finalHit(ctx: BarContext): NoteEvent[] {
  if (!ctx.ending) return [];
  const { bpb } = ctx;
  const { ringBeats } = ctx.ending;
  const ev: NoteEvent[] = [{ start: bpb, dur: ringBeats, note: DRUM.crash, vel: 118, part: "drums" }, { start: bpb, dur: 0.2, note: DRUM.kick, vel: 118, part: "drums" }];
  if (ctx.genre.ending.drums === "roll") {
    for (let t = 0.25; t < ringBeats - 0.25 - EPS; t += 0.25) {
      const toms = [DRUM.snare, DRUM.tomHi, DRUM.tomMid, DRUM.tomLo];
      ev.push({ start: bpb + t, dur: 0.1, note: toms[Math.floor((t / ringBeats) * toms.length)], vel: vel(60 + (50 * t) / ringBeats), part: "drums" });
    }
    ev.push({ start: bpb + ringBeats, dur: 2, note: DRUM.crash, vel: 124, part: "drums" }, { start: bpb + ringBeats, dur: 0.2, note: DRUM.kick, vel: 124, part: "drums" });
  }
  return ev;
}

/** What a drum bar says about itself besides its notes: the stretch it filled. */
interface DrumInfo {
  fill?: Window;
}

function drumsBar(ctx: BarContext, rand: Rand, catchAt?: Window, info?: DrumInfo): NoteEvent[] {
  const g = ctx.genre.drums;
  const { bpb, level } = ctx;
  if (ctx.kind === "count_in") {
    const clicks: NoteEvent[] = [];
    const pickup = g.pickup && bpb >= 2 ? g.pickup : null;
    for (let b = 0; b < (pickup ? bpb - 1 : bpb); b++) clicks.push({ start: b, dur: 0.1, note: DRUM.stick, vel: b === 0 ? 100 : 80, part: "drums" });
    if (pickup) clicks.push(...drumLinesToEvents(pickup, g.grid, 1, "normal", "hat", 2, bpb - 1));
    return clicks;
  }
  const lines = choose(g.levels[level], ctx, rand);
  const only = !!ctx.stingersOnly;
  let ev = only ? [] : drumLinesToEvents(lines, g.grid, bpb, ctx.feel, ctx.cymbal, level);

  // Ghost notes on empty sixteenths, away from other snare hits and off the beat.
  const chance = g.ghosts[level];
  if (!only && chance > 0 && ctx.feel !== "double_time") {
    const snares = ev.filter((e) => e.note === DRUM.snare || e.note === DRUM.stick).map((e) => e.start);
    for (let t = 0.25; t < bpb - EPS; t += 0.25) {
      if (Math.abs(t - Math.round(t)) < EPS) continue;
      if (snares.some((s) => Math.abs(s - t) < 0.3)) continue;
      if (rand() < chance) ev.push({ start: t, dur: 0.1, note: DRUM.snare, vel: vel(22 + rand() * 14), part: "drums" });
    }
  }

  // Open-hat lift into the next phrase.
  const phraseEnd = ctx.barInPhrase === ctx.phraseBars - 1;
  if (ctx.cymbal === "hat" && level >= 2 && phraseEnd && !ev.some((e) => e.note === DRUM.openHat)) {
    const last = ev.filter((e) => e.note === DRUM.hat && Math.abs(e.start - Math.round(e.start)) > EPS && e.start >= bpb - 1).pop();
    if (last) {
      last.note = DRUM.openHat;
      last.dur = 0.45;
      last.vel = vel(last.vel + 8);
    }
  }

  let stingers = ctx.stingers;
  // A short fill at the end of some phrases, more often at higher intensity. A catch is the bar's answer: the draw is
  // still made, so the rest of the bar plays as it would have, but the fill gives way.
  const phraseFill = !only && !stingers.includes("fill") && phraseEnd && !ctx.lastBarOfSection && rand() < g.phraseFills[level];
  if (phraseFill && !catchAt) stingers = [...stingers, "fill"];
  if (catchAt && !only) ev = catchIn(ev, catchAt, level);
  for (const s of stingers) {
    if (s === "fill") {
      const maxBeats = ctx.lastBarOfSection || ctx.kind === "ending" ? 4 : 1;
      const fill = pickFill(g, level, bpb, maxBeats, rand);
      if (fill) {
        ev = withFill(ev, fill, g.grid, bpb, level);
        if (info) info.fill = { from: bpb - fill.beats, to: bpb };
      }
    } else if (s === "crash") ev = crashHit(ev, level);
    else {
      ev = [...ev.filter((e) => e.note !== DRUM.snare), ...riser(bpb)];
      if (info) info.fill = { from: 0, to: bpb };
    }
  }

  ev.push(...finalHit(ctx));
  return ev;
}

// ---------- bass ----------

const BASS_LO = 28;
const BASS_HI = 55;

function fold(n: number, lo = BASS_LO, hi = BASS_HI): number {
  while (n > hi) n -= 12;
  while (n < lo) n += 12;
  return n;
}

/** The octave of pitch class `pc` closest to `near`, inside the bass range. */
function nearest(pc: number, near: number, lo = BASS_LO, hi = BASS_HI): number {
  let best = fold(pc + 36, lo, hi);
  for (let n = lo; n <= hi; n++) if (n % 12 === ((pc % 12) + 12) % 12 && Math.abs(n - near) < Math.abs(best - near)) best = n;
  return best;
}

export function approachNote(target: number, from: number, mode: GenrePack["bass"]["approach"], rand: Rand, targetChord: Chord | null, genre?: string): number {
  const m = mode === "mixed" ? pickWeighted(["chromatic", "scale", "fifth"] as const, (x) => (x === "chromatic" ? 2 : 1), rand()) : mode;
  if (m === "fifth") return fold(from <= target ? target - 5 : target + 7);
  if (m === "scale" && targetChord) {
    const scale = chordScale(targetChord, genre).map((s) => (targetChord.root + s) % 12);
    const below = [1, 2].map((d) => target - d).find((n) => scale.includes(((n % 12) + 12) % 12));
    if (below !== undefined) return fold(below);
  }
  // Chromatic: from below when coming up to the target, from above when coming down.
  return fold(from < target || (from === target && rand() < 0.5) ? target - 1 : target + 1);
}

/** A bass line's working state within one bar; across bars it is the role's memory. */
interface BassState {
  last: number;
}

/** The bass's first note before any bar has sounded. */
const BASS_START = 38;

function parseBassToken(t: string): { deg: string; octave: number; accent: boolean } {
  let s = t;
  const accent = s.endsWith("!");
  if (accent) s = s.slice(0, -1);
  let octave = 0;
  if (s.endsWith("'")) (octave = 12), (s = s.slice(0, -1));
  else if (s.endsWith(",")) (octave = -12), (s = s.slice(0, -1));
  return { deg: s, octave, accent };
}

function walkBar(ctx: BarContext, st: BassState, rand: Rand): NoteEvent[] {
  const { slots, bpb, genre } = ctx;
  // The band that plays the performed harmony knows a b9 has no natural 9 (policy version 3).
  const scaleGenre = ctx.harmony ? genre.id : undefined;
  const out: NoteEvent[] = [];
  const twoFeel = ctx.feel === "half_time";
  const beats = twoFeel ? Array.from({ length: Math.ceil(bpb / 2) }, (_, i) => i * 2) : Array.from({ length: bpb }, (_, i) => i);
  for (const b of beats) {
    const slot = slotAt(slots, b);
    const chord = slot.chord;
    const slotEnd = slot.start + slot.dur;
    const target = chordAfter(slots, b, ctx.next) ?? chord;
    const stepLen = twoFeel ? 2 : 1;
    const lastBeforeChange = b + stepLen >= slotEnd - EPS;
    let note: number;
    if (Math.abs(b - slot.start) < EPS) note = nearest(chord.bass, st.last, BASS_LO, 50);
    else if (lastBeforeChange) {
      const tNote = nearest(target.bass, st.last, BASS_LO, 50);
      note = approachNote(tNote, st.last, genre.bass.approach === "chromatic" ? "mixed" : genre.bass.approach, rand, target, scaleGenre);
    } else {
      // Step through the chord scale toward the next target, preferring chord tones.
      const tNote = nearest(target.bass, st.last, BASS_LO, 50);
      const dir = Math.sign(tNote - st.last) || (rand() < 0.5 ? 1 : -1);
      const scale = chordScale(chord, scaleGenre).map((s) => (chord.root + s) % 12);
      const tones = [0, degreeSemis(chord, "3"), degreeSemis(chord, "5"), degreeSemis(chord, "7")].map((s) => (chord.root + s) % 12);
      const cands: number[] = [];
      for (let n = st.last - 5; n <= st.last + 5; n++) {
        if (n === st.last || n < BASS_LO || n > 50) continue;
        if (!scale.includes(n % 12)) continue;
        if (Math.sign(n - st.last) !== dir && rand() < 0.8) continue;
        cands.push(n);
      }
      note = cands.length ? pickWeighted(cands, (n) => (tones.includes(n % 12) ? 3 : 1) / (1 + Math.abs(n - st.last) / 3), rand()) : fold(st.last + dir * 2);
    }
    const v = vel((b === 0 ? 96 : 86) * LEVEL_GAIN[ctx.level] + (rand() - 0.5) * 6);
    // Skip note: a ghosted pickup on the "and" into the next beat.
    if (!twoFeel && b < bpb - 1 && rand() < genre.bass.skipChance) {
      out.push({ start: b, dur: 0.45, note, vel: v, part: "bass" }, { start: b + 0.5, dur: 0.4, note, vel: vel(v * 0.55), part: "bass" });
    } else out.push({ start: b, dur: stepLen * 0.92, note, vel: v, part: "bass" });
    st.last = note;
  }
  return out;
}

function bassBar(ctx: BarContext, st: BassState, rand: Rand): NoteEvent[] {
  const { slots, bpb, genre, level } = ctx;
  const g = genre.bass;
  const scaleGenre = ctx.harmony ? genre.id : undefined;
  if (ctx.kind === "count_in") {
    if (!ctx.firstChord || !genre.drums.pickup) return [];
    const tNote = bassNote(ctx.firstChord);
    st.last = tNote;
    return [{ start: bpb - 0.5, dur: 0.45, note: approachNote(tNote, tNote - 2, "chromatic", rand, ctx.firstChord), vel: 84, part: "bass" }];
  }
  let out: NoteEvent[];
  if (g.walkLevels.includes(level)) out = walkBar(ctx, st, rand);
  else {
    const steps = placeSteps(choose(g.levels[level], ctx, rand), g.grid, bpb, ctx.feel);
    out = [];
    for (const s of steps) {
      const slot = slotAt(slots, s.start);
      const chord = slot.chord;
      const { deg, octave, accent } = parseBassToken(s.token);
      const onBeat = Math.abs(s.start - Math.round(s.start)) < EPS;
      let note: number;
      let v = (accent ? 112 : onBeat ? 94 : 80) * LEVEL_GAIN[level];
      let dur = Math.max(0.1, s.dur * 0.92);
      if (deg === "x") (note = bassNote(chord)), (v = 26), (dur = 0.06);
      else if (deg === "g") (note = bassNote(chord)), (v = 46), (dur = Math.min(dur, 0.15));
      else if (deg === "N") note = bassNote(chordAfter(slots, s.start, ctx.next) ?? chord);
      else if (deg === "A") {
        const target = chordAfter(slots, s.start, ctx.next) ?? chord;
        note = approachNote(nearest(target.bass, st.last), st.last, g.approach, rand, target, scaleGenre);
      } else if (deg === "R" || deg === "1") note = fold(bassNote(chord) + octave);
      // The band that plays the performed harmony keeps a written slash bass as the foot of the chord: its root's octave is the bass note's.
      else if (ctx.harmony && chord.bass !== chord.root && degreeSemis(chord, deg) % 12 === 0) note = fold(bassNote(chord) + degreeSemis(chord, deg) + octave);
      else note = fold(bassRoot(chord) + degreeSemis(chord, deg) + octave);
      out.push({ start: s.start, dur, note, vel: vel(v), part: "bass" });
      if (deg !== "x" && deg !== "g") st.last = note;
    }
    // Lead into a chord change: turn the bar's last note into an approach.
    const next = ctx.next;
    if (next && rand() < g.approachChance[level] && !steps.some((s) => s.token.startsWith("A") && s.start >= bpb - 1)) {
      const lastSlot = slots[slots.length - 1];
      const target = nearest(next.bass, st.last);
      const lastNote = [...out].reverse().find((e) => e.start >= Math.max(bpb - 1, lastSlot.start + 0.5) - EPS && e.vel > 50);
      if (lastNote && lastNote.note % 12 !== target % 12) lastNote.note = approachNote(target, st.last, g.approach, rand, next, scaleGenre);
      else if (!lastNote && level >= 1 && !out.some((e) => e.start >= bpb - 0.5 - EPS))
        out.push({ start: bpb - 0.5, dur: 0.45, note: approachNote(target, st.last, g.approach, rand, next, scaleGenre), vel: vel(80 * LEVEL_GAIN[level]), part: "bass" });
    }
  }
  if (ctx.ending) {
    const root = nearest(ctx.ending.tonic.bass, st.last, BASS_LO, 45);
    out.push({ start: bpb, dur: ctx.ending.ringBeats, note: root, vel: 108, part: "bass" });
    if (genre.ending.drums === "roll") out.push({ start: bpb + ctx.ending.ringBeats, dur: 1.5, note: root, vel: 116, part: "bass" });
  }
  return out;
}

// ---------- comping ----------

/** A comping part's working state within one bar; across bars it is the role's memory. */
interface ChordState {
  voicing: number[] | null;
  /** A guitar's last grip root, when the last voicing was not a grip (a hinted slot's guide tones): what the next grip is chosen near. */
  root?: number;
}

/** Guitar shapes as intervals over a root on the low strings. */
function guitarShape(chord: Chord, style: "power" | "grip" | "shell3"): number[] {
  const has = (s: number) => chord.intervals.includes(s);
  const third = degreeSemis(chord, "3");
  const fifth = has(6) && !has(7) ? 6 : 7;
  const minor = has(3) && !has(4);
  const seventh = has(10) ? 10 : has(11) ? 11 : has(9) && has(6) ? 9 : null;
  if (style === "power") return [0, fifth, 12];
  if (style === "shell3") return [0, seventh ?? (minor ? 10 : 9), third + 12];
  return [0, fifth, seventh ?? 12, third + 12];
}

/**
 * The voicing a slot's hint asks for (v0.7.1), or null when the hint can't be
 * played here: the guide tones alone, the guide tones with the b9 on top, or
 * the chord a b9 resolves to, with the top voice led down to its 5th.
 */
function hintedVoicing(chord: Chord, slot: ChordSlot, range: [number, number], st: ChordState): number[] | null {
  const [lo, hi] = range;
  const center = (lo + hi) / 2;
  const guide = guideTones(chord);
  if (slot.voicing === "guide") return stackVoicing(guide, st.voicing, lo, hi, center);
  if (slot.voicing === "colour") return stackVoicing([...guide, (chord.root + 1) % 12], st.voicing, lo, hi, center);
  if (slot.voicing === "resolve" && slot.from !== undefined && st.voicing) {
    // The b9 falls a semitone to the 5th; the third and seventh move the least they can.
    const held = [...st.voicing].reverse().find((n) => n % 12 === slot.from);
    const fifth = (chord.root + degreeSemis(chord, "5")) % 12;
    if (held === undefined || (held - 1) % 12 !== fifth || held - 1 < lo) return null;
    const rest = guide.filter((pc) => pc !== fifth);
    const others = rest.length ? voiceLead(rest, st.voicing.filter((n) => n !== held), lo, hi, center) : [];
    return [...others, held - 1].sort((a, b) => a - b);
  }
  return null;
}

/** Voice a chord for a comping part: keys-style voice leading, or a guitar grip whose root moves the least. A slot's hint, when the band agreed on one, comes first. */
function voiceComp(chord: Chord, voicing: CompVoicing, range: [number, number], st: ChordState, slot?: ChordSlot): number[] {
  const hinted = slot?.voicing ? hintedVoicing(chord, slot, range, st) : null;
  if (hinted) {
    // A guitar remembers the root of the grip it was last in, through any number of hinted slots.
    if ((voicing === "power" || voicing === "grip" || voicing === "shell3") && st.root === undefined && st.voicing?.length) st.root = st.voicing[0];
    return (st.voicing = hinted);
  }
  let v: number[];
  if (voicing === "power" || voicing === "grip" || voicing === "shell3") {
    const lo = range[0];
    // After a hinted slot the lowest note is a guide tone, not a root: the grip is chosen near the root it last had.
    const prevRoot = st.root ?? st.voicing?.[0] ?? lo + 5;
    const shape = guitarShape(chord, voicing);
    const low = lo + ((((chord.root - lo) % 12) + 12) % 12);
    // The root stays on the low strings (up to about the 7th fret of the A string) and moves the least.
    const roots = [low, low + 12].filter((r) => r <= lo + 16 && r + shape[shape.length - 1] <= range[1] + 4);
    const root = roots.length ? roots.reduce((a, b) => (Math.abs(b - prevRoot) < Math.abs(a - prevRoot) ? b : a)) : low;
    v = shape.map((s) => root + s);
    delete st.root;
  } else v = voiceLead(voicingPcs(chord, voicing as VoicingStyle), st.voicing, range[0], range[1], (range[0] + range[1]) / 2);
  st.voicing = v;
  return v;
}

function voice(chord: Chord, ctx: BarContext, st: ChordState, slot?: ChordSlot): number[] {
  const { voicing, range } = ctx.genre.chords;
  return voiceComp(chord, voicing, range, st, slot);
}

const COMP_VEL: Record<string, number> = { X: 100, x: 82, p: 92, g: 34 };

function chordsBar(ctx: BarContext, st: ChordState, rand: Rand, leave?: Window, yielded?: readonly number[], scratched?: readonly number[]): NoteEvent[] {
  return compBar(ctx, ctx.genre.chords, "chords", (c, slot) => voice(c, ctx, st, slot), rand, leave, yielded, scratched);
}

/**
 * One bar of comping from a pattern row: keys, guitar and pad. `p` pushes the
 * next chord early; a chord change the pattern doesn't hit gets a hit anyway.
 *
 * `leave` is a stretch of the bar another role has the foreground in: the
 * hits that would start there are not played, and a note sounding into it ends
 * where it starts. Every draw and every voicing is made as before, so the rest
 * of the bar, and the voice leading into the next, are what they would have been.
 *
 * `yielded` are the slots the other comper owns (its attack there is a scratch,
 * or nothing), and `scratched` those of them the owner only scratches: a chord
 * this one is holding rings on through those, and is cut only at a slot the
 * owner strikes.
 */
function compBar(ctx: BarContext, g: { grid: number; levels: Variant<string[]>[][] }, part: Part, voicingFor0: (c: Chord, slot?: ChordSlot) => number[], rand: Rand, leave?: Window, yielded?: readonly number[], scratched: readonly number[] = []): NoteEvent[] {
  const { slots, bpb, level } = ctx;
  if (ctx.kind === "count_in") return [];
  const steps: Step[] = placeSteps(choose(g.levels[level], ctx, rand), g.grid, bpb, ctx.feel);
  const out: NoteEvent[] = [];
  const voiced = new Map<string, number[]>();
  const voicingFor = (c: Chord, slot?: ChordSlot) => {
    const key = slot?.voicing ? `${c.symbol}:${slot.voicing}` : c.symbol;
    let v = voiced.get(key);
    if (!v) voiced.set(key, (v = voicingFor0(c, slot)));
    return v;
  };
  const hit = (start: number, dur: number, chord: Chord, v: number, slot?: ChordSlot) => {
    const voicing = voicingFor(chord, slot);
    if (leave && start >= leave.from - EPS && start < leave.to - EPS) return;
    let held = leave && start < leave.from - EPS && start + dur > leave.from + EPS ? Math.max(0.05, leave.from - start) : dur;
    let weight = v;
    if (yielded?.length) {
      if (yielded.some((at) => Math.abs(at - start) < 1e-3)) {
        // The other comper owns this slot: a scratch where this one would have struck, and nothing where it was a scratch already.
        if (isGhost(vel(v))) return;
        weight = COMP_VEL.g;
        held = Math.min(held, 0.06);
      } else {
        // A grip ringing through a slot the other owns is cut short at it, unless the other only scratches there.
        const cut = yielded.find((at) => at > start + EPS && at < start + held - EPS && !scratched.some((s) => Math.abs(s - at) < 1e-3));
        if (cut !== undefined) held = Math.max(0.05, cut - start);
      }
    }
    for (const note of voicing) out.push({ start, dur: held, note, vel: vel(weight), part });
  };
  const covered = new Set<ChordSlot>();
  for (const s of steps) {
    const slot = slotAt(slots, s.start);
    const push = s.token === "p" && s.start + s.dur >= slot.start + slot.dur - EPS;
    const chord = push ? (chordAfter(slots, s.start, ctx.next) ?? slot.chord) : slot.chord;
    // A hit that pushes the next chord early is voiced like that chord: with its slot's hint in this bar, or leading the b9 down into the next.
    const target = push ? (slotAfter(slots, s.start) ?? (slot.voicing === "colour" && chord !== slot.chord ? { start: bpb, dur: 0, chord, voicing: "resolve" as const, from: (slot.chord.root + 1) % 12 } : undefined)) : slot;
    if (!push) covered.add(slot);
    const ghost = s.token === "g";
    const v = ghost ? COMP_VEL.g : COMP_VEL[s.token] * LEVEL_GAIN[level] + (rand() - 0.5) * 6;
    hit(s.start, ghost ? 0.06 : Math.max(0.1, s.dur * 0.9), chord, v, target);
  }
  // A chord that changes mid-bar with no hit gets one, so the harmony is always heard.
  const fillChanges = part === "chords" || steps.length > 0; // a guitar or pad sitting out a bar stays out
  for (const slot of slots) if (fillChanges && !covered.has(slot) && slot.dur >= 1 && !(ctx.feel === "half_time" && slot.start > 0)) hit(slot.start, Math.min(slot.dur, 1) * 0.9, slot.chord, 70 * LEVEL_GAIN[level], slot);
  if (ctx.ending) hit(bpb, ctx.ending.ringBeats, ctx.ending.tonic, 96);
  return out;
}

// ---------- guitar, pad, percussion ----------

function guitarBar(ctx: BarContext, st: ChordState, rand: Rand, leave?: Window, yielded?: readonly number[], scratched?: readonly number[]): NoteEvent[] {
  const g = ctx.genre.guitar;
  if (!g) return [];
  return compBar(ctx, g, "guitar", (c, slot) => voiceComp(c, g.voicing, g.range, st, slot), rand, leave, yielded, scratched);
}

/** A pad note that is let go early is let go this many beats before it would have been, and never shorter than a sixteenth. */
const RELEASE_BEATS = 0.5;
/** The notes a pad lets go early are those within this many semitones of the register it clears. */
const REGISTER_MARGIN = 2;

/**
 * A pad holds the harmony. With `sustain` a note both chords of a change have
 * is held through it, not struck again. With `release` the notes in the
 * register the player is in are let go early. `leave` is a stretch another
 * role has the foreground in: nothing starts in it, and what rings into it is
 * cut where it starts. Every draw and voicing is made as without them.
 */
function padBar(ctx: BarContext, st: ChordState, rand: Rand, shape: Shape = {}): NoteEvent[] {
  const g: CompPack | null = ctx.genre.pad;
  if (!g || ctx.kind === "count_in") return [];
  const steps = placeSteps(choose(g.levels[ctx.level], ctx, rand), g.grid, ctx.bpb, ctx.feel);
  let out: NoteEvent[] = [];
  // A pad holds the harmony: a long note is split at each chord change, so it never rings over the wrong chord.
  for (const s of steps) {
    let held = new Map<number, NoteEvent>();
    for (const slot of ctx.slots) {
      const a = Math.max(s.start, slot.start);
      const b = Math.min(s.start + s.dur, slot.start + slot.dur);
      if (b - a < 0.25 - EPS) continue;
      // Softer than the pattern letters say: a pad swells rather than strikes.
      const v = (COMP_VEL[s.token] ?? 70) * LEVEL_GAIN[ctx.level] * 0.8 + (rand() - 0.5) * 4;
      const now = new Map<number, NoteEvent>();
      for (const note of voiceComp(slot.chord, g.voicing, g.range, st, slot)) {
        const before = held.get(note);
        if (shape.sustain && before && Math.abs(before.start + before.dur / 0.97 - a) < 0.05) {
          before.dur = (b - before.start) * 0.97;
          now.set(note, before);
        } else {
          const e: NoteEvent = { start: a, dur: (b - a) * 0.97, note, vel: vel(v), part: "pad" };
          out.push(e);
          now.set(note, e);
        }
      }
      held = now;
    }
  }
  if (ctx.ending) for (const note of voiceComp(ctx.ending.tonic, g.voicing, g.range, st)) out.push({ start: ctx.bpb, dur: ctx.ending.ringBeats, note, vel: 80, part: "pad" });
  const clear = shape.release;
  if (clear) out = out.map((e) => (e.start < ctx.bpb - EPS && e.note >= clear[0] - REGISTER_MARGIN && e.note <= clear[1] + REGISTER_MARGIN && e.dur > 0.25 + EPS ? { ...e, dur: Math.max(0.25, e.dur - RELEASE_BEATS) } : e));
  const leave = shape.leave;
  if (leave) out = out.filter((e) => !(e.start >= leave.from - EPS && e.start < leave.to - EPS)).map((e) => (e.start < leave.from - EPS && e.start + e.dur > leave.from + EPS ? { ...e, dur: Math.max(0.05, leave.from - e.start) } : e));
  return out;
}

/** General MIDI percussion notes. */
export const PERC: Record<PercLine, number> = {
  tambourine: 54, cowbell: 56, bongo_hi: 60, bongo_lo: 61, conga_mute: 62, conga_hi: 63, conga_lo: 64, cabasa: 69, shaker: 70, claves: 75,
};

/** What the kit already has, as the percussion hears it: the accents it plays and the stretches it fills or catches. */
interface Thinning {
  accents: readonly number[];
  windows: readonly Window[];
}
/** An accent this close, in beats, to one of the kit's is the kit's too. */
const ACCENT_NEAR = 0.06;

/** The subdivision is the percussion's own and stays; with `thin`, an accent the kit already plays, or one under its fill or catch, is played as a plain stroke. */
function percussionBar(ctx: BarContext, rand: Rand, thin?: Thinning): NoteEvent[] {
  const g = ctx.genre.percussion;
  if (!g || ctx.kind === "count_in") return [];
  const lines: PercLines = choose(g.levels[ctx.level], ctx, rand);
  const out: NoteEvent[] = [];
  const covered = (start: number) => !!thin && (thin.accents.some((a) => Math.abs(a - start) < ACCENT_NEAR) || thin.windows.some((w) => start >= w.from - EPS && start < w.to - EPS));
  for (const [line, row] of Object.entries(lines) as [PercLine, string][]) {
    for (const s of placeSteps(drumSteps(row), g.grid, ctx.bpb, ctx.feel)) {
      const token = s.token === "X" && covered(s.start) ? "x" : s.token;
      const v = token === "g" ? CHAR_VEL.g : CHAR_VEL[token] * LEVEL_GAIN[ctx.level];
      out.push({ start: s.start, dur: 0.1, note: PERC[line], vel: vel(v + (rand() - 0.5) * 8), part: "percussion" });
    }
  }
  return out;
}

// ---------- the generator ----------

/** What a role remembers before its first bar. */
export function initialMemory(part: Part): RoleMemory {
  if (part === "bass") return { last: BASS_START };
  if (part === "chords" || part === "guitar" || part === "pad") return { voicing: null };
  return {};
}

/**
 * Role → bar generator. A role reads the memory its last sounded bar left and
 * returns its notes with the memory it will have once these have sounded.
 * Nothing is changed in place. A new role in v0.2 registers here; the engine
 * walks the genre's lineup.
 */
type RoleGen = (ctx: BarContext, rand: Rand, memory: RoleMemory, shape: Shape) => { events: NoteEvent[]; nextMemory: RoleMemory; fill?: Window };

/**
 * What the plan asks of a role's bar beyond its groove: a catch to play, a
 * stretch to leave to someone else, slots to give up to the other comper, a
 * note to hold across a chord change or let go early, accents to leave out.
 */
interface Shape {
  catchAt?: Window;
  leave?: Window;
  yielded?: readonly number[];
  scratched?: readonly number[];
  sustain?: boolean;
  release?: [number, number];
  thin?: Thinning;
}

const stateless = (bar: (ctx: BarContext, rand: Rand, shape: Shape) => NoteEvent[]): RoleGen => (ctx, rand, memory, shape) => ({ events: bar(ctx, rand, shape), nextMemory: memory });

const comping =
  (bar: (ctx: BarContext, st: ChordState, rand: Rand, shape: Shape) => NoteEvent[]): RoleGen =>
  (ctx, rand, memory, shape) => {
    const st: ChordState = { voicing: memory.voicing ?? null, ...(memory.root !== undefined ? { root: memory.root } : {}) };
    const events = bar(ctx, st, rand, shape);
    const { root: _stale, ...rest } = memory;
    return { events, nextMemory: { ...rest, voicing: st.voicing, ...(st.root !== undefined ? { root: st.root } : {}) } };
  };

const ROLES: Record<Part, RoleGen> = {
  drums: (ctx, rand, memory, shape) => {
    const info: DrumInfo = {};
    const events = drumsBar(ctx, rand, shape.catchAt, info);
    return { events, nextMemory: memory, ...(info.fill ? { fill: info.fill } : {}) };
  },
  bass: (ctx, rand, memory) => {
    const st: BassState = { last: memory.last ?? BASS_START };
    const events = bassBar(ctx, st, rand);
    return { events, nextMemory: { ...memory, last: st.last } };
  },
  chords: comping((ctx, st, rand, shape) => chordsBar(ctx, st, rand, shape.leave, shape.yielded, shape.scratched)),
  guitar: comping((ctx, st, rand, shape) => guitarBar(ctx, st, rand, shape.leave, shape.yielded, shape.scratched)),
  pad: comping((ctx, st, rand, shape) => padBar(ctx, st, rand, shape)),
  percussion: stateless((ctx, rand, shape) => percussionBar(ctx, rand, shape.thin)),
};

/** How far from an agreed kick a bass attack can sit and still be moved onto it, in beats: a slip of the hand, not another rhythm. */
export const KICK_SNAP = 0.125;

/** The roles that leave a stretch of the bar to the one who has the foreground there: the keys, and from version 4 every role that comps. */
const leavers = (ctx: BarContext): readonly Part[] => (ctx.comping ? ["chords", "guitar", "pad"] : ["chords"]);

/** Bass attacks moved onto the kick the drummer agreed to, when they were a slip away from it. Never adds, drops or re-pitches a note. */
export function lockToKick(events: NoteEvent[], kicks: readonly number[]): NoteEvent[] {
  return events.map((e) => {
    let near: number | undefined;
    for (const k of kicks) if (Math.abs(k - e.start) <= KICK_SNAP + EPS && (near === undefined || Math.abs(k - e.start) < Math.abs(near - e.start))) near = k;
    return near === undefined || near === e.start ? e : { ...e, start: near };
  });
}

const same = (a: NoteEvent[], b: NoteEvent[]) => a.length === b.length && a.every((e, i) => e.start === b[i].start && e.dur === b[i].dur && e.note === b[i].note && e.vel === b[i].vel);

/** What a realized bar was: the notes, the memory once they've sounded, and the action it amounted to when that isn't the one asked for. */
export interface Realized {
  events: NoteEvent[];
  nextMemory: RoleMemory;
  played?: RoleAction;
  /** Drums: the stretch of the bar a fill or riser took over. */
  fill?: Window;
  /** True when an external/non-deterministic realizer (e.g. a neural musician) produced these notes, so the commit record stores them for exact replay. */
  recorded?: boolean;
}

/**
 * One role's bar from the memory it last committed: the notes on the straight
 * grid, and the memory once they have sounded. Pure, so a draft can be dropped,
 * a fallback prepared or a bar retried without changing what the next bar
 * plays; the caller stores `nextMemory` when the bar is published.
 *
 * An intentional rest is an empty bar. It skips the pattern altogether, and
 * with it compBar's hit on a chord change the pattern left empty.
 *
 * `directive` is what the ensemble settled for this role: the action, and the
 * plan it belongs to, which carries the parameters (a window left open, an
 * accent to land on, the comping slots to give up). Left out, the role keeps
 * its groove. What the plan reserved is left whatever the action, so a
 * fallback can't play into a window reserved for another role or hold on to a
 * slot it gave up; what a role chooses for itself (a pad's sustain or release,
 * the percussion's thinning) is its action's. `played` says what the bar
 * amounted to: a window cleared first, then a slot yielded, then the role's own
 * choice; "keep" when none of them changed a note.
 */
export function realizeRole(part: Part, ctx: BarContext, memory: RoleMemory = initialMemory(part), directive: RoleDirective = {}): Realized {
  if (directive.action === "rest") return { events: [], nextMemory: memory };
  const { plan } = directive;
  const make = (shape: Shape) => {
    // Pattern choice is keyed by where we are in the section, so a section keeps its character;
    // everything else (ghosts, approaches) by the absolute bar.
    const pick = rngFor(ctx.seed, "pattern", part, ctx.genre.id, ctx.section, ctx.barInSection, ctx.level, ctx.feel);
    const vary = rngFor(ctx.seed, "vary", part, ctx.bar);
    let first = true;
    const rand = () => (first ? ((first = false), pick()) : vary());
    return ROLES[part](ctx, rand, memory, shape);
  };

  const reply = plan?.reply;
  if (part === "drums" && directive.action === "catch" && reply?.role === "drums") {
    return { ...make({ catchAt: { from: reply.from, to: reply.to } }), played: "catch" };
  }
  const leave: Shape = leavers(ctx).includes(part) && reply && reply.role !== part ? { leave: { from: reply.from, to: reply.to } } : {};
  const given = ctx.comping && plan?.comping ? plan.comping.filter((c) => c.yielded === part) : [];
  const yielded = given.map((c) => c.at);
  const scratched = given.filter((c) => c.ghost).map((c) => c.at);
  const own: Shape = {};
  if (ctx.comping && plan) {
    if (part === "pad" && (directive.action === "sustain" || directive.action === "release")) {
      own.sustain = true;
      if (directive.action === "release" && plan.playerRegister) own.release = plan.playerRegister;
    }
    if (part === "percussion" && directive.action === "thin") own.thin = { accents: plan.accents ?? [], windows: [plan.fill, reply?.role === "drums" ? { from: reply.from, to: reply.to } : undefined].filter((w): w is Window => !!w) };
  }
  const extra = yielded.length > 0 || Object.keys(own).length > 0;
  if (leave.leave || extra) {
    const base = make({});
    const cleared = make(leave);
    if (!same(cleared.events, base.events)) return !extra ? { ...cleared, played: "clear" } : { ...make({ ...leave, ...(yielded.length ? { yielded, scratched } : {}), ...own }), played: "clear" };
    if (!extra) return { ...cleared, played: "keep" };
    const gaveUp = make({ ...leave, ...(yielded.length ? { yielded, scratched } : {}) });
    const all = make({ ...leave, ...(yielded.length ? { yielded, scratched } : {}), ...own });
    if (!same(gaveUp.events, cleared.events)) return { ...all, played: "yield" };
    if (!same(all.events, gaveUp.events)) return { ...all, played: own.thin ? "thin" : own.release && !same(all.events, make({ ...leave, sustain: true }).events) ? "release" : "sustain" };
    return { ...all, played: "keep" };
  }
  const got = make({});
  if (part === "bass" && directive.action === "align" && plan?.kick?.length) {
    const events = lockToKick(got.events, plan.kick);
    return { ...got, events, played: same(events, got.events) ? "keep" : "align" };
  }
  // Asked for more than the groove (a catch with no window of its own, a clear with nothing to clear): the groove it is.
  return directive.action && directive.action !== "keep" ? { ...got, played: "keep" } : got;
}

/**
 * The v0.7 path: every call to generate() commits the memory straight away,
 * since a PartGenerator has no later point to publish at. The musicians
 * (musicians.ts) call realizeRole() themselves and commit once the bar is out.
 */
export class GrooveGenerator implements PartGenerator {
  /** Each role's committed memory; the musicians take it over when they come on, and give it back when they go. */
  memory: Memories = {};

  /** What external realizers played in the bar last generated: the only notes a replay can't work out again. */
  external: ExternalNotes | null = null;

  /** `saved`: external notes of a bar played before, by bar (a recording played back exactly). */
  constructor(
    private realizers: Realizers = {},
    private saved?: ReadonlyMap<number, ExternalNotes>,
  ) {}

  generate(ctx: BarContext): Partial<Record<Part, NoteEvent[]>> {
    const out: Partial<Record<Part, NoteEvent[]>> = {};
    const external: ExternalNotes = {};
    const saved = ctx.stingersOnly ? undefined : this.saved?.get(ctx.bar);
    for (const p of ctx.parts) {
      const memory = this.memory[p] ?? initialMemory(p);
      const was = saved?.[p];
      const custom: Realized | null | undefined = was ? { events: was.notes.map((e) => ({ ...e })), nextMemory: { ...was.memory }, recorded: true } : this.realizers[p]?.(ctx, memory, {});
      const { events, nextMemory } = custom || realizeRole(p, ctx, this.memory[p]);
      if (custom?.recorded) external[p] = { notes: events.map((e) => ({ ...e })), memory: { ...nextMemory } };
      this.memory[p] = nextMemory;
      out[p] = events;
    }
    this.external = Object.keys(external).length ? external : null;
    return out;
  }
}

