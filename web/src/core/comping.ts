// Comping slots (v0.7.1, increment 3): who owns a beat or an offbeat when keys
// and guitar both attack it. The coordinator reads what the two would play
// (their notes on the straight grid), and the genre's comping order says who
// owns each kind of slot. The other comper keeps its place in the rhythm but
// not its weight: its attack at that slot becomes a ghost, or nothing when it
// was a ghost already, so the two never sound the same sixteenth alike. The
// owner's attack stands, so a slot is only ever yielded to an attack that
// sounds.

import type { NoteEvent, Part } from "./types";

/** The kinds of slot two compers can both want: on a beat, on the "and" of one, or on a sixteenth between. */
export const COMPING_SLOTS = ["beat", "eighth", "sixteenth"] as const;
export type CompingKind = (typeof COMPING_SLOTS)[number];

/** The roles that comp: the two that can want the same slot. Pad sustains, so it holds no slot of its own. */
export const COMPERS: readonly Part[] = ["chords", "guitar"];

/** The genre's comping order: who owns each kind of slot when keys and guitar both attack it. A kind left out is nobody's: both play it as written. */
export type CompingOrder = Partial<Record<CompingKind, "chords" | "guitar">>;

/** A slot both compers attacked, who owns it and who gave it up. */
export interface CompingSlot {
  /** The slot, in beats from the start of the bar. */
  at: number;
  kind: CompingKind;
  owner: Part;
  yielded: Part;
  /** Both attacked it with a scratch: the owner only plays a ghost note there, which leaves a chord the other holds through it alone. Left out when the owner strikes. */
  ghost?: true;
}

/** Hits quieter than this are ghosts: a scratch or a muted chop, not a stroke. */
export const GHOST_VEL = 48;
export const isGhost = (vel: number): boolean => vel < GHOST_VEL;

const EPS = 1e-6;
const near = (x: number) => Math.abs(x - Math.round(x)) < EPS;

/** What kind of slot a beat position is, on the straight grid. */
export function slotKind(start: number): CompingKind {
  if (near(start)) return "beat";
  if (near(start * 2)) return "eighth";
  return "sixteenth";
}

const keyOf = (start: number) => Math.round(start * 1000) / 1000;

/** The weight of each attack in a bar: "sounded" when any of its notes is a stroke, "ghost" when all are scratches. */
function weights(events: readonly NoteEvent[], bpb: number): Map<number, "ghost" | "sounded"> {
  const out = new Map<number, "ghost" | "sounded">();
  for (const e of events) {
    if (e.start < -EPS || e.start >= bpb - EPS) continue;
    const k = keyOf(e.start);
    if (!isGhost(e.vel)) out.set(k, "sounded");
    else if (!out.has(k)) out.set(k, "ghost");
  }
  return out;
}

/**
 * The slots keys and guitar both attack with the same weight, each given to the
 * role the genre's order names for that kind of slot. Attacks of different
 * weight already sit together (a stroke over a scratch) and are left alone; a
 * kind of slot the order doesn't name is nobody's.
 */
export function settleComping(order: CompingOrder | undefined, keys: readonly NoteEvent[], guitar: readonly NoteEvent[], bpb: number): CompingSlot[] {
  if (!order) return [];
  const a = weights(keys, bpb);
  const b = weights(guitar, bpb);
  const out: CompingSlot[] = [];
  for (const [at, weight] of a) {
    if (b.get(at) !== weight) continue;
    const kind = slotKind(at);
    const owner = order[kind];
    if (!owner) continue;
    out.push({ at, kind, owner, yielded: owner === "chords" ? "guitar" : "chords", ...(weight === "ghost" ? { ghost: true as const } : {}) });
  }
  return out.sort((x, y) => x.at - y.at);
}
