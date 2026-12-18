// The hands-on gate's takes (v0.7.1, docs/testing/v0.7.1.md): one recorded
// jam played three ways, so a blind listening test compares like with like.
//
//   B  the jam as it was heard (the musicians' records played back);
//   O  the same jam on the v0.7 band (musicians off, the same notes of yours
//      and the same seed);
//   A  B with the comping (keys, guitar) of O: what the band would have been
//      if the compers hadn't listened. A and B differ only in the comping.
//
// A bar where the band moved the harmony keeps B's comping in A, or A's keys
// would play the written chord over B's bass playing another.

import type { BarPlan } from "./engine";
import { SessionPlayer, harmonyNote, type SessionFile } from "./session";
import { shownReason } from "./shown";
import type { NoteEvent, Part } from "./types";

/** The parts A takes from O. */
export const COMPERS: readonly Part[] = ["chords", "guitar"];
/** A note counts as louder in A than in B from this many velocity steps (a ghosted note against a full one). */
const LOUDER = 20;

export interface GateBar {
  bar: number;
  /** The compers that play differently in A. */
  parts: Part[];
  /** Notes A plays that B doesn't (or plays well under): what a listener could hear go missing in B. */
  onlyA: number;
  /** Notes B plays that A doesn't. */
  onlyB: number;
  /** Where in the bar (beats) the notes only A plays fall. */
  beats: number[];
  /** The band's own reason for the bar, as Stage showed it. */
  reason: string | null;
}

export interface GateTakes {
  b: BarPlan[];
  o: BarPlan[];
  a: BarPlan[];
  /** Bars where A and B differ, in order. */
  bars: GateBar[];
  /** Bars where the band moved the harmony, so A kept B's comping. */
  harmonyKept: number[];
  /** The compers in the lineup at some point of the take. */
  compers: Part[];
  /** Why the take can't be compared, when it can't. */
  problem?: string;
}

function stepAll(p: SessionPlayer, bars: number): BarPlan[] {
  const out: BarPlan[] = [];
  for (let k = 0; k < bars; k++) {
    const plan = p.nextBar();
    if (!plan) break;
    out.push(plan);
  }
  return out;
}

const key = (e: NoteEvent) => `${e.part}:${e.note}:${Math.round(e.start * 4)}`;
const sameLine = (x: NoteEvent[], y: NoteEvent[]) => x.length === y.length && x.map(key).sort().join() === y.map(key).sort().join();

/** What one bar's comping does in A against B: notes only A plays, notes only B plays. */
function compare(a: NoteEvent[], b: NoteEvent[]): { onlyA: NoteEvent[]; onlyB: NoteEvent[] } {
  const left = new Map<string, NoteEvent[]>();
  for (const e of b) left.set(key(e), [...(left.get(key(e)) ?? []), e]);
  const onlyA: NoteEvent[] = [];
  for (const e of a) {
    const m = left.get(key(e));
    const hit = m?.shift();
    if (!hit) onlyA.push(e);
    else if (e.vel - hit.vel >= LOUDER) onlyA.push(e);
  }
  const onlyB = [...left.values()].flat();
  return { onlyA, onlyB };
}

/** Play a recorded jam as B, O and A. */
export function gateTakes(file: SessionFile): GateTakes {
  const bars = file.bars.length;
  const b = stepAll(new SessionPlayer(file), bars);
  const o = stepAll(new SessionPlayer(file, file.controls, { musicians: false, substitutions: false, records: false }), bars);
  const compers = COMPERS.filter((p) => b.some((plan) => plan.layers.includes(p)));
  const empty: GateTakes = { b, o, a: b, bars: [], harmonyKept: [], compers };
  if (!file.musicians && !file.controls.some((c) => c.kind === "musicians" && c.on)) return { ...empty, problem: "the musicians were off for the whole jam: B is O" };
  if (o.length !== b.length || o.some((p, i) => p.bar !== b[i].bar || p.kind !== b[i].kind)) return { ...empty, problem: "the take without the musicians doesn't line up bar for bar with the jam" };
  if (!compers.length) return { ...empty, problem: "no keys or guitar in the lineup: nothing for A to change" };

  const harmonyKept: number[] = [];
  const gateBars: GateBar[] = [];
  const a = b.map((plan, i) => {
    const ord = o[i];
    const bass = (p: BarPlan) => p.events.filter((e) => e.part === "bass");
    if (harmonyNote(plan).performed || !sameLine(bass(plan), bass(ord))) {
      if (compers.some((p) => !sameLine(plan.events.filter((e) => e.part === p), ord.events.filter((e) => e.part === p)))) harmonyKept.push(plan.bar);
      return plan;
    }
    const swap = (p: NoteEvent["part"]) => p !== "player" && compers.includes(p) && plan.layers.includes(p);
    const events = [...plan.events.filter((e) => !swap(e.part)), ...ord.events.filter((e) => swap(e.part))];
    const parts = compers.filter((p) => swap(p) && !sameLine(plan.events.filter((e) => e.part === p), ord.events.filter((e) => e.part === p)));
    const { onlyA, onlyB } = compare(ord.events.filter((e) => swap(e.part)), plan.events.filter((e) => swap(e.part)));
    if (parts.length || onlyA.length || onlyB.length) {
      gateBars.push({
        bar: plan.bar,
        parts: [...new Set([...parts, ...[...onlyA, ...onlyB].map((e) => e.part as Part)])],
        onlyA: onlyA.length,
        onlyB: onlyB.length,
        beats: [...new Set(onlyA.map((e) => Math.round(e.start * 4) / 4))].sort((x, y) => x - y),
        reason: shownReason(plan),
      });
    }
    return { ...plan, events };
  });
  return { b, o, a, bars: gateBars, harmonyKept, compers };
}
