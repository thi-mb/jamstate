// What Stage, the recap and the fretboard show of a bar the musicians played
// (v0.7.1), read in one place so they never disagree: the chords the band
// performed (which are the written ones unless it agreed on something else),
// the chord sounding at a beat and the one coming, the reason the band gave for
// what it did, and what each role did, from the commit record's `played` (what
// the roles actually played, a fallback included), never from the plan's
// `actions` (what they were asked to do).
//
// A role the player has silenced on Stage is never named: what it did with the
// bar isn't something the player was given (see `Snapshot.heard`).

import type { Chart } from "./chart";
import type { BarPlan } from "./engine";
import { performedChords } from "./harmony";
import type { PlayedAction } from "./musicians";
import { displayChord, parseChord, type Chord } from "./theory";
import { PARTS, PART_LABELS, type Part } from "./types";

/** A chord and the beats it sounds over. */
export interface ShownSlot {
  start: number;
  dur: number;
  chord: Chord;
}

const EPS = 1e-6;

const tryParse = (symbol: string): Chord | null => {
  try {
    return parseChord(symbol);
  } catch {
    return null;
  }
};

/**
 * The chord slots of a bar as every reader shows them: the chords the band
 * performed when it plays by the musicians' policies (in charted play and
 * Follow Me alike), else Follow Me's live chords, else the chart's.
 */
export function shownSlots(chart: Chart, plan: BarPlan): ShownSlot[] {
  if (plan.kind === "count_in") return [];
  const performed = performedChords(plan.slots);
  if (performed) return performed;
  if (plan.liveHarmony && plan.chords.length) {
    const dur = chart.beatsPerBar / plan.chords.length;
    const live = plan.chords.map((sym, k) => ({ start: k * dur, dur, chord: tryParse(sym) }));
    if (live.every((s) => s.chord)) return live as ShownSlot[];
  }
  return chart.sections.get(plan.section)?.barChords(plan.barInSection) ?? [];
}

/** The slot sounding at `beat` of a bar, the first when the beat falls outside them all. */
export function slotAt<T extends { start: number; dur: number }>(slots: readonly T[], beat: number): T | undefined {
  return slots.find((s) => beat >= s.start - EPS && beat < s.start + s.dur - EPS) ?? slots[0];
}

/** The chords of a bar in the form Stage shows, and the written ones when the band played something else (null otherwise). */
export interface ShownChords {
  chords: string[];
  written: string[] | null;
}

/**
 * Chords as they are shown: `played` are the chords the band performed,
 * `written` the ones on the chart, given only when they differ.
 */
export function describeChords(played: readonly string[], written?: readonly string[] | null): ShownChords {
  const differs = !!written?.length && (written.length !== played.length || written.some((w, i) => w !== played[i]));
  return { chords: played.map(displayChord), written: differs ? written!.map(displayChord) : null };
}

/** The chords of a bar to show: what the band performed, with the written ones beside them when they differ. */
export function shownChords(plan: Pick<BarPlan, "chords" | "slots" | "referenceSlots">): ShownChords {
  return describeChords(plan.slots?.length ? plan.slots.map((s) => s.chord) : plan.chords, plan.referenceSlots?.map((s) => s.chord));
}

/** Why the band played the bar as it did, in the musicians' own words; null when it simply played. */
export function shownReason(plan: Pick<BarPlan, "commit">): string | null {
  return plan.commit?.plan.reason ?? null;
}

/**
 * What the roles did in a bar beyond keeping to their groove, from what they
 * actually played, for the roles the player was given (not those it silenced).
 */
export function shownRoles(plan: Pick<BarPlan, "commit">): Partial<Record<Part, PlayedAction>> {
  const c = plan.commit;
  if (!c) return {};
  const out: Partial<Record<Part, PlayedAction>> = {};
  for (const p of PARTS) {
    const did = c.played[p];
    if (did && did !== "keep" && c.plan.heard.includes(p)) out[p] = did;
  }
  return out;
}

/** What the recap keeps of a bar's musicians: the reason and the roles' moves, each only when there is one. */
export function barNote(plan: Pick<BarPlan, "commit">): { reason?: string; roles?: Partial<Record<Part, PlayedAction>> } {
  const reason = shownReason(plan);
  const roles = shownRoles(plan);
  return { ...(reason ? { reason } : {}), ...(Object.keys(roles).length ? { roles } : {}) };
}

/** "bass align · keys clear"; empty when every role kept to its groove. */
export function rolesLine(roles: Partial<Record<Part, PlayedAction>>): string {
  return PARTS.filter((p) => roles[p]).map((p) => `${PART_LABELS[p]} ${roles[p]}`).join(" · ");
}

/** What Stage shows at a beat of a bar: the chord sounding, the next one and whether it is about to change (display forms). */
export interface StageChords {
  current: string | null;
  next: string | null;
  anticipate: boolean;
}

/**
 * The chord sounding at `beat` of `plan` and the one after it: the next slot
 * of the bar, else the first chord `nextPlan` performs, else (before that bar
 * is committed) Follow Me's own guess, `liveNext`, or the chart's next bar.
 */
export function stageChords(chart: Chart, plan: BarPlan | undefined, beat: number, nextPlan: BarPlan | undefined, liveNext?: string | null): StageChords {
  if (!plan) return { current: null, next: null, anticipate: false };
  const lastBeat = chart.beatsPerBar - beat <= 1;
  const slots = shownSlots(chart, plan);
  const idx = slots.findIndex((s) => beat >= s.start - EPS && beat < s.start + s.dur - EPS);
  const current = (slots[idx >= 0 ? idx : 0])?.chord.symbol ?? null;
  const show = (symbol: string | null | undefined) => (symbol ? displayChord(symbol) : null);
  const out = (next: string | null | undefined, anticipate: boolean): StageChords => ({ current: show(current), next: show(next), anticipate });

  if (idx >= 0 && idx + 1 < slots.length) return out(slots[idx + 1].chord.symbol, slots[idx + 1].start - beat <= 1);
  const after = nextPlan ? shownSlots(chart, nextPlan)[0]?.chord.symbol : undefined;
  if (after) return out(after, lastBeat);
  if (plan.liveHarmony) return out(liveNext ?? plan.chords[0] ?? null, lastBeat);
  if (plan.kind === "count_in") return out(chart.sections.get(chart.form[0])?.barChords(0)[0]?.chord.symbol ?? null, lastBeat);
  // Look ahead to the next bar in the chart before bar N+1 commits.
  const sec = chart.sections.get(plan.section);
  if (sec && plan.barInSection + 1 < sec.bars) return out(sec.barChords(plan.barInSection + 1)[0]?.chord.symbol ?? null, lastBeat);
  const nextPos = plan.formPos + 1 < chart.form.length ? plan.formPos + 1 : 0;
  return out(chart.sections.get(chart.form[nextPos])?.barChords(0)[0]?.chord.symbol ?? null, lastBeat);
}
