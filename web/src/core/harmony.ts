// Harmony the band agrees on (v0.7.1, increment 3). The written chords are the
// reference: nothing here changes the chart, and a bar plays them unless the
// roles that sound its pitches propose the same change. One case, transposable,
// at a dominant resolving to a major tonic (G7 to C):
//   - a b9 the player holds for two beats and has held at this cadence on the
//     previous pass too, and resolves to the root, colours the dominant as
//     G7b9: the bass stays on G, the compers voice the b9 over the guide tones
//     and lead it down to the 5th of the tonic;
//   - a clearly voiced dominant a tritone away (Db F Ab Cb), repeated and
//     resolving into the tonic, becomes Db7 for everyone, when the player has
//     allowed substitutions and the genre permits them; otherwise the bass keeps
//     the written root and the compers play the guide tones both chords share;
//   - a passing b9, a single pass, a pass that resolves elsewhere, a slash
//     bass or two proposals that differ leave the written chord.
// Policies propose (proposeHarmony reads only the shared snapshot); the
// coordinator settles (settleHarmony); the notes are played from the settled
// slots (performedContext).

import type { ChordSlot } from "./chart";
import type { BarContext } from "./engine";
import type { HarmonyChoice, Observation, RoleIntention, SlotSpan, Snapshot } from "./musicians";
import { displayChord, flat9Symbol, isPlainDominant, parseChord, resolvesTo, tritoneSymbol, type Chord } from "./theory";
import { nameRoles, type Part } from "./types";

/** A b9 is held when it sounds for this many beats in its slot (two, with room for the player's timing). */
const HOLD_BEATS = 1.85;
/** Notes this close together, in beats, sound as one voicing. */
const VOICE_SPREAD = 0.2;
/** An attack this early, in beats, still belongs to the slot it leads into. */
const SLACK = 0.25;
/** How far past its slot, in beats, the resolution is looked for (and so how long a pass takes to be fully heard). */
const RESOLVE_BEATS = 1;
/** Notes of the substitute, with its root, that make a voicing. */
const MIN_VOICED = 3;
/** How many consecutive passes must show the same thing before the band takes it up. */
export const MIN_PASSES = 2;

/** The roles whose proposals decide the chords: the ones that sound them. The rest play what is settled. */
const VOTERS: readonly Part[] = ["bass", "chords"];
/** From the comping version on, the guitar and the pad sound the chords' pitches too, and vote like the keys: a root change needs every one of them. */
const PITCHED_VOTERS: readonly Part[] = ["bass", "chords", "guitar", "pad"];
/** The roles a b9 colour or the guide tones are voiced by: the ones that comp. With none in the bar there is nothing to hear of either. */
const COMPING: readonly Part[] = ["chords", "guitar", "pad"];

/** After a b9 colour at the end of a bar: the bar the tonic comes in, what to lead down from, and the tonic the b9 was led into. */
export interface Resolving {
  bar: number;
  from: number;
  tonic: string;
}

/** A dominant in the bar that resolves to a major tonic. */
interface Spot {
  slot: number;
  dominant: Chord;
  tonic: Chord;
  tonicSymbol: string;
  start: number;
  dur: number;
}

const tryParse = (symbol: string | null | undefined): Chord | null => {
  if (!symbol) return null;
  try {
    return parseChord(symbol);
  } catch {
    return null;
  }
};

const pcOf = (note: number) => ((note % 12) + 12) % 12;

/** Dominants in a bar's slots that resolve to a major chord (in the bar's next slot, or the first chord of the next bar). */
function spotsOf(slots: readonly SlotSpan[], next: string | null): Spot[] {
  const out: Spot[] = [];
  slots.forEach((s, i) => {
    const dominant = tryParse(s.chord);
    const tonicSymbol = slots[i + 1]?.chord ?? next;
    const tonic = tryParse(tonicSymbol);
    if (dominant && tonic && tonicSymbol && isPlainDominant(dominant) && resolvesTo(dominant, tonic)) out.push({ slot: i, dominant, tonic, tonicSymbol, start: s.start, dur: s.dur });
  });
  return out;
}

/** What the player did at one pass of a cadence. */
interface Lean {
  kind: "colour" | "voiced" | "none" | "unclear";
  evidence: string[];
}

/** Whether a pass of the cadence (the dominant sounding from beat `at` for `dur`) shows a held b9 or a voiced substitute, and that it resolves. */
function leanOf(obs: readonly Observation[], at: number, dur: number, spot: Spot): Lean {
  const end = at + dur;
  const inSlot = obs.filter((o) => o.onset >= at - SLACK && o.onset < end);
  // Where the dominant gives way: the first note of the tonic, or an attack just ahead of it.
  const arrival = obs.find((o) => o.onset >= end - SLACK && o.onset < end + RESOLVE_BEATS);

  const subRoot = (spot.dominant.root + 6) % 12;
  const subPcs = new Set([0, 4, 7, 10].map((i) => (subRoot + i) % 12));
  const tonicPcs = new Set(spot.tonic.intervals.map((i) => (spot.tonic.root + i) % 12));
  for (const first of inSlot) {
    const group = inSlot.filter((o) => o.onset >= first.onset - 1e-9 && o.onset <= first.onset + VOICE_SPREAD);
    const pcs = new Set(group.map((o) => pcOf(o.note)));
    if (pcs.size < MIN_VOICED || !pcs.has(subRoot) || ![...pcs].every((p) => subPcs.has(p))) continue;
    if (!arrival || !tonicPcs.has(pcOf(arrival.note))) return { kind: "unclear", evidence: [] };
    return { kind: "voiced", evidence: [...group.map((o) => o.id), arrival.id] };
  }

  const flat9 = (spot.dominant.root + 1) % 12;
  const held = inSlot.find((o) => pcOf(o.note) === flat9 && Math.min(o.dur, end - o.onset) >= HOLD_BEATS);
  if (!held) return { kind: "none", evidence: [] };
  if (!arrival || pcOf(arrival.note) !== spot.dominant.root) return { kind: "unclear", evidence: [] };
  return { kind: "colour", evidence: [held.id, arrival.id] };
}

/** The earlier passes of this cadence, nearest first, that were heard through their resolution by the cutoff: where the dominant sounded, in beats. */
function passesOf(snap: Snapshot, spot: Spot): number[] {
  if (snap.cutoff === undefined) return [];
  const chord = snap.slots[spot.slot].chord;
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
  const out: number[] = [];
  for (const pb of [...snap.past].reverse()) {
    if (pb.bar >= snap.bar) continue;
    const i = pb.slots.findIndex((s, k) => s.chord === chord && near(s.start, spot.start) && near(s.dur, spot.dur) && (pb.slots[k + 1]?.chord ?? pb.next) === spot.tonicSymbol);
    if (i < 0) continue;
    const at = pb.bar * snap.bpb + spot.start;
    if (at + spot.dur + RESOLVE_BEATS <= snap.cutoff) out.push(at);
  }
  return out;
}

/** What the player has done at this cadence, if the last passes agree: the same thing, clearly, each time. */
function leaning(snap: Snapshot, spot: Spot): { kind: "colour" | "voiced"; evidence: string[] } | null {
  const passes = passesOf(snap, spot).slice(0, MIN_PASSES);
  if (passes.length < MIN_PASSES) return null;
  const leans = passes.map((at) => leanOf(snap.observations, at, spot.dur, spot));
  const kind = leans[0].kind;
  if ((kind !== "colour" && kind !== "voiced") || leans.some((l) => l.kind !== kind)) return null;
  return { kind, evidence: [...new Set(leans.flatMap((l) => l.evidence))] };
}

/**
 * What a role proposes for the bar's harmony from the player's last passes at
 * its cadences (version 3, charted play): nothing when there is nothing to
 * hear, or when the follower owns the harmony.
 */
export function proposeHarmony(snap: Snapshot): HarmonyChoice[] | undefined {
  if (!snap.harmony || snap.live || snap.kind !== "play" || !snap.past.length) return undefined;
  const out: HarmonyChoice[] = [];
  for (const spot of spotsOf(snap.slots, snap.next)) {
    const lean = leaning(snap, spot);
    if (!lean) continue;
    const written = snap.slots[spot.slot].chord;
    if (lean.kind === "colour") out.push({ slot: spot.slot, kind: "colour", chord: flat9Symbol(spot.dominant), reason: `the player holds the flat 9 over ${written}`, evidence: lean.evidence });
    else if (snap.substitutions.includes("tritone")) out.push({ slot: spot.slot, kind: "tritone", chord: tritoneSymbol(spot.dominant), reason: `the player voices ${tritoneSymbol(spot.dominant)} over ${written}`, evidence: lean.evidence });
    else out.push({ slot: spot.slot, kind: "guide", chord: written, reason: `the player leans away from ${written}`, evidence: lean.evidence });
  }
  return out.length ? out : undefined;
}

/** What the coordinator settled for a bar's harmony. */
export interface HarmonyDecision {
  /** The performed slots, with the compers' voicing where the band agreed on one. */
  slots: SlotSpan[];
  /** Whether any chord is other than the one written. */
  differs: boolean;
  /** Whether a root changed, which every pitched role must be able to play. */
  rootChange: boolean;
  changes: { slot: number; kind: HarmonyChoice["kind"]; evidence: string[] }[];
  reason?: string;
  /** A b9 left sounding at the end of the bar, for the next bar's tonic to lead down from. */
  resolving: Resolving | null;
}

/**
 * The band's chords for the bar: the written ones, with a change only where
 * every role that sounds the chords' pitches proposes the same one. A role that
 * saw nothing to change, or proposed something else, keeps the written chord;
 * a root change also needs every pitched role in the bar to have proposed it
 * (so a missing or failed part never plays a chord its partner didn't).
 * `pending` is a b9 the last bar left sounding.
 */
export function settleHarmony(snap: Snapshot, intentions: Partial<Record<Part, RoleIntention>>, pending: Resolving | null, opts: { rootChange?: boolean } = {}): HarmonyDecision {
  const slots: SlotSpan[] = snap.referenceSlots.map((s) => ({ start: s.start, dur: s.dur, chord: s.chord }));
  const decision: HarmonyDecision = { slots, differs: false, rootChange: false, changes: [], resolving: null };
  const voters = (snap.comping ? PITCHED_VOTERS : VOTERS).filter((r) => snap.active.includes(r));
  const compers = COMPING.filter((r) => snap.active.includes(r));
  // The band performs the chord whoever is heard (a Stage mute is post-engine), but the line that says who kept to it names only the
  // compers the player can hear: a muted guitar isn't something the player was given.
  const heardCompers = compers.filter((r) => snap.heard.includes(r));
  const reasons: string[] = [];

  if (voters.length && !snap.live) {
    for (const spot of spotsOf(snap.referenceSlots, snap.next)) {
      const votes = voters.filter((r) => intentions[r]).map((r) => intentions[r]!.harmony?.find((h) => h.slot === spot.slot) ?? null);
      const first = votes[0];
      if (!first || votes.some((v) => !v || v.kind !== first.kind || v.chord !== first.chord)) continue;
      const written = snap.referenceSlots[spot.slot].chord;
      // A change is only what it says it is: the proposal is checked against the written chord, whoever made it.
      const valid =
        (first.kind === "colour" && first.chord === flat9Symbol(spot.dominant)) ||
        (first.kind === "tritone" && first.chord === tritoneSymbol(spot.dominant) && snap.substitutions.includes("tritone") && opts.rootChange !== false && voters.every((r) => intentions[r])) ||
        (first.kind === "guide" && first.chord === written);
      if (!valid) continue;
      // A colour or a guide voicing is the compers' to play: a bar with none of them has nothing of it to claim.
      if ((first.kind === "colour" || first.kind === "guide") && !compers.length) continue;
      slots[spot.slot] = { ...slots[spot.slot], chord: first.chord, ...(first.kind === "colour" ? { voicing: "colour" as const } : first.kind === "guide" ? { voicing: "guide" as const } : {}) };
      decision.changes.push({ slot: spot.slot, kind: first.kind, evidence: [...first.evidence] });
      if (first.kind === "tritone") decision.rootChange = true;
      if (first.kind === "colour") reasons.push(`Band coloured ${displayChord(written)} as ${displayChord(first.chord)}`);
      else if (first.kind === "tritone") reasons.push(`Band took ${displayChord(written)} as ${displayChord(first.chord)}`);
      else if (heardCompers.length) reasons.push(`${nameRoles(heardCompers)} kept to the guide tones of ${displayChord(written)}`);
      // A b9 is led down into the tonic: in this bar when the tonic follows in it, else in the next.
      if (first.kind === "colour") {
        const from = (spot.dominant.root + 1) % 12;
        if (spot.slot + 1 < slots.length) slots[spot.slot + 1] = { ...slots[spot.slot + 1], voicing: "resolve", from };
        else decision.resolving = { bar: snap.bar + 1, from, tonic: spot.tonicSymbol };
      }
    }
  }
  if (pending && pending.bar === snap.bar && slots[0]?.chord === pending.tonic && !slots[0].voicing) slots[0] = { ...slots[0], voicing: "resolve", from: pending.from };

  decision.differs = slots.some((s, i) => s.chord !== snap.referenceSlots[i].chord);
  if (reasons.length) decision.reason = reasons.join("; ");
  return decision;
}

/** The bar's context with the band's chords in place of the written ones: what the roles are played from. */
export function performedContext(ctx: BarContext, slots: readonly SlotSpan[]): BarContext {
  return {
    ...ctx,
    harmony: true,
    slots: slots.map((s, i): ChordSlot => ({
      start: s.start,
      dur: s.dur,
      chord: ctx.slots[i]?.chord.symbol === s.chord ? ctx.slots[i].chord : parseChord(s.chord),
      ...(s.voicing ? { voicing: s.voicing, ...(s.from !== undefined ? { from: s.from } : {}) } : {}),
    })),
  };
}

/** A plan's performed slots with their chords parsed, for whoever reads the band's harmony (the conductor, the fretboard, the guitar's chord prior); null when the plan has none. */
export function performedChords(slots: readonly SlotSpan[] | undefined): { start: number; dur: number; chord: Chord }[] | null {
  if (!slots?.length) return null;
  const out: { start: number; dur: number; chord: Chord }[] = [];
  for (const s of slots) {
    const chord = tryParse(s.chord);
    if (!chord) return null;
    out.push({ start: s.start, dur: s.dur, chord });
  }
  return out;
}
