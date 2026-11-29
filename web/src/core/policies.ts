// The listening policies (v0.7.1, increment 2): what drums, bass and keys do
// with the player. Each is a pure function of the shared snapshot and the
// role's own committed memory (musicians.ts); the coordinator settles what
// they share. A policy never reads another role's intention: it reads the
// player, and the coordinator makes the plan.

import { proposeHarmony } from "./harmony";
import { HISTORY_BARS, LISTENING_VERSION, MIN_RECURRING, passThrough, type Policies, type Policy, type Snapshot } from "./musicians";

/** The policies of a version: 1 keeps every groove; 2 listens; 3 listens and takes part in the band's harmony. */
export function policiesFor(version: number): Policies {
  return version >= LISTENING_VERSION ? LISTENING_POLICIES : {};
}

// ---------- the player's figure ----------

/** Sixteenths to a beat: the grid the player's accents are heard on. */
const STEPS_PER_BEAT = 4;
/** Passes of a figure, shortest first, in bars. */
const PERIODS = [1, 2, 4];
/** A figure needs this many attacks to be a figure and not a note. */
const MIN_ATTACKS = 3;
/** Of the figure's attacks that have already come round in the pass being played, this many must be heard again. */
const MIN_RECALL = 2;
/** Bars the drummer waits after a catch before listening for the next. */
const COOLDOWN_BARS = 2;

/** A repeated figure of the player's that leaves its last beat open, and the beat it leaves. */
export interface Figure {
  /** Bars to a pass. */
  bars: number;
  /** The open stretch of the pass's last bar, in beats. */
  from: number;
  to: number;
  /** How many earlier passes (fully heard) played it exactly. */
  recurring: number;
  /** The notes behind it. */
  evidence: string[];
}

/** The sixteenth steps the player attacked in each bar, a chord's notes together counting once; the observations behind each. */
function attacksByBar(snap: Snapshot): Map<number, Map<number, string[]>> {
  const perBar = snap.bpb * STEPS_PER_BEAT;
  const out = new Map<number, Map<number, string[]>>();
  for (const o of snap.observations) {
    const at = Math.round(o.onset * STEPS_PER_BEAT);
    const bar = Math.floor(at / perBar);
    const steps = out.get(bar) ?? out.set(bar, new Map()).get(bar)!;
    const ids = steps.get(at - bar * perBar) ?? steps.set(at - bar * perBar, []).get(at - bar * perBar)!;
    ids.push(o.id);
  }
  return out;
}

const same = (a: number[], b: number[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Whether the player is repeating a figure that leaves its last beat open, so
 * that this bar, the last of a pass, is where the next gap comes.
 *
 * The figure is one to four bars of the player's attacks on the sixteenth
 * grid. It counts when the two most recent passes that were fully heard (bars
 * up to the one before the bar before this) played exactly the same attacks,
 * its last bar is silent through the final beat after playing into the two
 * beats before it, and the pass under way so far, up to the cutoff, has
 * played what the figure plays by then. A breath that happens once, a pass
 * that was different, or a bar that was only half heard in time is not a
 * figure, so none of them asks the drummer to answer.
 */
export function findFigure(snap: Snapshot): Figure | null {
  if (snap.cutoff === undefined || !snap.observations.length) return null;
  const { bpb, bar: B } = snap;
  const openFrom = (bpb - 1) * STEPS_PER_BEAT;
  const heard = attacksByBar(snap);
  const stepsIn = (bar: number) => [...(heard.get(bar)?.keys() ?? [])].sort((a, b) => a - b);
  const first = Math.max(0, B - HISTORY_BARS);

  for (const L of PERIODS) {
    // A pass is L bars ending at B - k*L. The first fully heard one ends at or before B - 2: the bar before this was heard only up to the cutoff.
    const pass = (k: number): number[][] | null => {
      const last = B - k * L;
      if (last > B - 2 || last - (L - 1) < first) return null;
      return Array.from({ length: L }, (_, j) => stepsIn(last - (L - 1) + j));
    };
    const k0 = Math.ceil(2 / L);
    const figure = pass(k0);
    if (!figure) continue;
    // A pass that is a shorter figure played over and over is that figure, which was already weighed above.
    if (PERIODS.some((p) => p < L && L % p === 0 && figure.every((bar, j) => same(bar, figure[j % p])))) continue;
    const lastBar = figure[L - 1];
    if (figure.reduce((n, bar) => n + bar.length, 0) < MIN_ATTACKS) continue;
    if (!lastBar.length || lastBar.some((s) => s >= openFrom) || Math.max(...lastBar) < openFrom - 2 * STEPS_PER_BEAT) continue;
    let recurring = 1;
    for (let k = k0 + 1; ; k++) {
      const earlier = pass(k);
      if (!earlier || !earlier.every((bar, j) => same(bar, figure[j]))) break;
      recurring++;
    }
    if (recurring < MIN_RECURRING) continue;

    // The pass under way: its bars that were fully heard play the figure's own, and the bar before this one, heard up to
    // the cutoff, plays the figure's bar before the last (for a one-bar figure, the same bar).
    if (!figure.slice(0, L - 2).every((bar, j) => same(stepsIn(B - (L - 1) + j), bar))) continue;
    const expected = figure[Math.max(0, L - 2)];
    const into = snap.cutoff - (B - 1) * bpb;
    const due = expected.filter((s) => s / STEPS_PER_BEAT <= into + 1e-9);
    const got = new Set(stepsIn(B - 1));
    if (due.length < MIN_RECALL || !due.every((s) => got.has(s))) continue;

    const evidence: string[] = [];
    const lastBarIndex = B - k0;
    for (let j = 0; j < L; j++) for (const ids of heard.get(lastBarIndex - (L - 1) + j)?.values() ?? []) evidence.push(...ids);
    for (const s of due) evidence.push(...(heard.get(B - 1)?.get(s) ?? []));
    return { bars: L, from: bpb - 1, to: bpb, recurring, evidence: [...new Set(evidence)] };
  }
  return null;
}

// ---------- the three policies ----------

/**
 * Drums: keep the groove, and when the player has been leaving the same beat
 * open pass after pass, catch it on the snare on this pass. The catch is the
 * answer for the phrase: no catch against a stinger's fill, a break, a trade,
 * an answer already given in the phrase or one in the last couple of bars.
 */
const drums: Policy = (snap, memory) => {
  const base = passThrough("drums")(snap, memory)!;
  if (snap.kind !== "play" || !snap.heard.includes("drums")) return base;
  // The arrangement's fill or riser is the drummer's own answer for the bar (a riser replaces every snare hit), and says so.
  if (snap.stingers.includes("fill") || snap.stingers.includes("riser")) return { ...base, planned: "fill" };
  if (snap.cue || snap.trading || snap.trade || snap.answered) return base;
  if (snap.bar - (memory.repliedAt ?? -Infinity) < COOLDOWN_BARS) return base;
  const figure = findFigure(snap);
  if (!figure) return base;
  const attacks = [0, 0.5, 0.75].map((o) => figure.from + o).filter((t) => t < figure.to);
  return {
    ...base,
    action: "catch",
    alternative: "keep",
    attacks,
    reply: { from: figure.from, to: figure.to, recurring: figure.recurring },
    evidence: figure.evidence,
    reason: "the player keeps leaving the last beat open",
  };
};

/**
 * Bass: keep the riff, whatever the player does with it. The bass listens to
 * the kick the drummer agrees, not to the player's figure: its alternative is
 * to land its attacks on that kick. From version 3 it also says what the
 * player's last passes ask of the harmony, and the coordinator settles it with
 * the keys (the bass keeps the written root unless both propose another).
 */
const bass: Policy = (snap, memory) => {
  const harmony = proposeHarmony(snap);
  return { ...passThrough("bass")(snap, memory)!, alternative: "align", ...(harmony ? { harmony } : {}) };
};

/**
 * Keys: ordinary comping. When the plan gives another role the foreground,
 * the alternative leaves that stretch of the bar open and plays the rest.
 * From version 3 it proposes the same harmony the bass does, from the same
 * snapshot.
 */
const keys: Policy = (snap, memory) => {
  const harmony = proposeHarmony(snap);
  return { ...passThrough("chords")(snap, memory)!, alternative: "clear", ...(harmony ? { harmony } : {}) };
};

export const LISTENING_POLICIES: Policies = { drums, bass, chords: keys };
