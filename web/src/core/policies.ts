// The listening policies (v0.7.1, increment 2): what drums, bass and keys do
// with the player. Each is a pure function of the shared snapshot and the
// role's own committed memory (musicians.ts); the coordinator settles what
// they share. A policy never reads another role's intention: it reads the
// player, and the coordinator makes the plan.

import { proposeHarmony } from "./harmony";
import { COMPING_VERSION, HISTORY_BARS, LISTENING_VERSION, MIN_RECURRING, passThrough, type Policies, type Policy, type Snapshot } from "./musicians";

/**
 * The policies of a version: 1 keeps every groove; 2 listens; 3 listens and
 * takes part in the band's harmony; 4 gives the guitar, the pad and the
 * percussion policies too, and lets the compers share their slots.
 */
export function policiesFor(version: number): Policies {
  return version >= COMPING_VERSION ? COMPING_POLICIES : version >= LISTENING_VERSION ? LISTENING_POLICIES : {};
}

// ---------- the player's figure ----------

/** Passes of a figure, shortest first, in bars. */
const PERIODS = [1, 2, 4];
/** A figure needs this many attacks to be a figure and not a note. */
const MIN_ATTACKS = 3;
/** Of the figure's attacks that have already come round in the pass being played, this many must be heard again. */
const MIN_RECALL = 2;
/** Bars the drummer waits after a catch before listening for the next. */
const COOLDOWN_BARS = 2;
/**
 * Notes this close together are one attack: a chord's notes, a strum. A strum
 * is the hand's, so it is measured in time and not in beats: each string
 * follows the one before within `STRUM_GAP` seconds (a slow strum, or a late
 * pitch estimate, still chains; a sixteenth at any tempo a player plays at is
 * further apart than that), and the whole strum is over within `STRUM_SPAN`.
 * Beats set the ceiling of both, so that at a fast tempo a run of short notes
 * is never taken for a strum: a gap is under a thirty-second, a strum under a
 * sixteenth.
 */
const STRUM_GAP = 0.05;
const STRUM_SPAN = 0.18;
const MAX_GAP_BEATS = 0.1;
const MAX_SPAN_BEATS = 0.2;
/**
 * Two attacks, in two passes, are the same attack when they fall this close
 * (beats from the bar line): a player's timing, not another rhythm. Passes are
 * compared by the player's own onsets rather than by a grid, so a constant lag
 * (nobody compensates the output latency) and swung eighths cancel out between
 * passes, and a little jitter does not move an attack to another step. It is
 * as wide as two attacks each wobbling by 0.08 of a beat (43 ms at 112 bpm) in
 * opposite ways, so a loose player is still caught, and short of a sixteenth
 * (0.25), which is another rhythm. It stays under DUE_LEAD, so an attack due
 * in the pass under way has been heard, played this late, by the cutoff.
 */
const MATCH = 0.17;
/** An attack this far before a bar line (a rushed downbeat) still belongs to the bar it leads into. */
const BAR_SLACK = 0.125;
/**
 * In the pass under way, an attack the earlier pass played is expected only
 * once it is this far (a sixteenth) behind the cutoff: a player a little late
 * has not played it yet, and that is not a different pass.
 */
const DUE_LEAD = 0.25;
/** A note still sounding past this far into the open beat (its midpoint) is not leaving it open. */
const OPEN_MID = 0.5;
/**
 * In a bar of this many attacks or more, two passes are still the same when
 * one attack of one is missing from the other: what the audio listener does
 * with a quick re-strike of the same chord (it hears one long chord), a ghost
 * note one pass has and the next hasn't. One, never two, and never a moved
 * attack (that is one missing and one extra: another rhythm). Never in the open
 * beat either: an attack there is the beat not being left open.
 */
const SPARE_FROM = 4;

/** A repeated figure of the player's that leaves its last beat open, and the beat it leaves. */
export interface Figure {
  /** Bars to a pass. */
  bars: number;
  /** The open stretch of the pass's last bar, in beats. */
  from: number;
  to: number;
  /** How many earlier passes (fully heard) played it: the same attacks, each in its place within the player's timing, one of them perhaps unheard (`SPARE_FROM`). */
  recurring: number;
  /** The notes behind it. */
  evidence: string[];
}

/** One attack of the player's: a chord's notes together, when they began and when the last of them stopped sounding (beats from the start of bar 0). */
export interface Attack {
  start: number;
  end: number;
  ids: string[];
}

/**
 * The attacks of each bar, in order, a chord's notes together counting once: a
 * note follows the attack under way when it comes within a strum's gap of the
 * one before it, and the attack is no longer than a strum. A note's length is
 * what has been heard of it by the cutoff.
 */
export function attacksByBar(snap: Snapshot): Map<number, Attack[]> {
  const out = new Map<number, Attack[]>();
  const beat = 60 / snap.bpm;
  const gap = Math.min(MAX_GAP_BEATS, STRUM_GAP / beat);
  const span = Math.min(MAX_SPAN_BEATS, STRUM_SPAN / beat);
  let open: Attack | null = null;
  let previous = -Infinity;
  for (const o of snap.observations) {
    const end = o.onset + o.dur;
    const joins = open && o.onset - previous <= gap && o.onset - open.start <= span;
    previous = o.onset;
    if (open && joins) {
      open.end = Math.max(open.end, end);
      open.ids.push(o.id);
      continue;
    }
    open = { start: o.onset, end, ids: [o.id] };
    const bar = Math.floor((o.onset + BAR_SLACK) / snap.bpb);
    (out.get(bar) ?? out.set(bar, []).get(bar)!).push(open);
  }
  return out;
}

/**
 * Whether the player is repeating a figure that leaves its last beat open, so
 * that this bar, the last of a pass, is where the next gap comes.
 *
 * The figure is one to four bars of the player's attacks. It counts when the
 * two most recent passes that were fully heard (bars up to the one before the
 * bar before this) played the same attacks, each within a sixteenth's grace of
 * the other, its last bar is silent through the final beat after playing into
 * the two beats before it, and the pass under way, up to the cutoff, has
 * played what the figure plays by then. A breath that happens once, a pass
 * that was different, or a bar that was only half heard in time is not a
 * figure, so none of them asks the drummer to answer.
 *
 * Silent means silent: a note held, or a chord left ringing, into the second
 * half of the open beat is a beat left occupied. And a pass the player plays a
 * little late is the same pass: only the attacks the figure had by a sixteenth
 * before the cutoff are looked for in the one under way.
 */
export function findFigure(snap: Snapshot): Figure | null {
  if (snap.cutoff === undefined || !snap.observations.length) return null;
  const { bpb, bar: B } = snap;
  const openFrom = bpb - 1;
  const heard = attacksByBar(snap);
  const attacks = (bar: number) => heard.get(bar) ?? [];
  const first = Math.max(0, B - HISTORY_BARS);
  /** Exactly the same attacks, each within the player's timing. */
  const same = (a: Attack[], aBar: number, b: Attack[], bBar: number) => a.length === b.length && a.every((x, i) => Math.abs(x.start - aBar * bpb - (b[i].start - bBar * bpb)) <= MATCH);
  /**
   * The same attacks, but for one that one bar has and the other hasn't (in a bar of `SPARE_FROM` or more). In the last bar of a pass
   * (`last`), not one in or at the edge of the open beat. The two bars' attacks are walked in order: a pair within `MATCH` is the same
   * attack, otherwise the earlier of the two is the one only its bar has.
   */
  const alike = (a: Attack[], aBar: number, b: Attack[], bBar: number, last: boolean) => {
    let spare = Math.max(a.length, b.length) >= SPARE_FROM ? 1 : 0;
    let i = 0;
    let j = 0;
    while (i < a.length || j < b.length) {
      const x = i < a.length ? a[i].start - aBar * bpb : Infinity;
      const y = j < b.length ? b[j].start - bBar * bpb : Infinity;
      if (Math.abs(x - y) <= MATCH) {
        i++;
        j++;
        continue;
      }
      const lone = Math.min(x, y);
      if (!spare || (last && lone >= openFrom - MATCH)) return false;
      spare--;
      if (x < y) i++;
      else j++;
    }
    return true;
  };
  // Whether anything the player had sounding is still sounding past the open beat's midpoint, in the bar ending a pass:
  // a note struck in it or held in from an earlier bar, but not the downbeat of the bar after, which a player may rush.
  const occupied = (bar: number) => {
    const mid = bar * bpb + openFrom + OPEN_MID;
    for (const [at, list] of heard) if (at <= bar) for (const a of list) if (a.end > mid) return true;
    return false;
  };

  for (const L of PERIODS) {
    // A pass is L bars ending at B - k*L. The first fully heard one ends at or before B - 2: the bar before this was heard only up to the cutoff.
    const pass = (k: number): { bars: Attack[][]; first: number } | null => {
      const last = B - k * L;
      if (last > B - 2 || last - (L - 1) < first) return null;
      return { bars: Array.from({ length: L }, (_, j) => attacks(last - (L - 1) + j)), first: last - (L - 1) };
    };
    const k0 = Math.ceil(2 / L);
    const found = pass(k0);
    if (!found) continue;
    const figure = found.bars;
    // A pass that is a shorter figure played over and over is that figure, which was already weighed above.
    if (PERIODS.some((p) => p < L && L % p === 0 && figure.every((bar, j) => same(bar, found.first + j, figure[j % p], found.first + (j % p))))) continue;
    const lastBar = figure[L - 1];
    if (figure.reduce((n, bar) => n + bar.length, 0) < MIN_ATTACKS) continue;
    const lastIndex = B - k0 * L;
    if (!lastBar.length || lastBar.some((a) => a.start - lastIndex * bpb >= openFrom) || lastBar[lastBar.length - 1].start - lastIndex * bpb < openFrom - 2) continue;
    if (occupied(lastIndex)) continue;
    let recurring = 1;
    for (let k = k0 + 1; ; k++) {
      const earlier = pass(k);
      if (!earlier || !earlier.bars.every((bar, j) => alike(bar, earlier.first + j, figure[j], found.first + j, j === L - 1)) || occupied(B - k * L)) break;
      recurring++;
    }
    if (recurring < MIN_RECURRING) continue;

    // The pass under way: its bars that were fully heard play the figure's own, and the bar before this one, heard up to
    // the cutoff, plays the figure's bar before the last (for a one-bar figure, the same bar) as far as a sixteenth short of it.
    if (!figure.slice(0, L - 2).every((bar, j) => alike(attacks(B - (L - 1) + j), B - (L - 1) + j, bar, found.first + j, false))) continue;
    const expectedBar = Math.max(0, L - 2);
    const expected = figure[expectedBar];
    const into = snap.cutoff - (B - 1) * bpb;
    const due = expected.filter((a) => a.start - (found.first + expectedBar) * bpb <= into - DUE_LEAD + 1e-9);
    if (due.length < MIN_RECALL) continue;
    const played = attacks(B - 1);
    const used = new Set<Attack>();
    const matched: Attack[] = [];
    for (const d of due) {
      const at = d.start - (found.first + expectedBar) * bpb;
      const m = played.find((g) => !used.has(g) && Math.abs(g.start - (B - 1) * bpb - at) <= MATCH);
      if (m) (used.add(m), matched.push(m));
    }
    // One attack due may be unheard, as in an earlier pass (`SPARE_FROM`), when the figure's bar has enough of them.
    if (matched.length < due.length - (expected.length >= SPARE_FROM ? 1 : 0)) continue;

    const evidence: string[] = [];
    for (const bar of figure) for (const a of bar) evidence.push(...a.ids);
    for (const a of matched) evidence.push(...a.ids);
    return { bars: L, from: openFrom, to: bpb, recurring, evidence: [...new Set(evidence)] };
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

// ---------- the five (version 4) ----------

/** The player's notes this many bars back, and no fewer than this many of them, make a register worth clearing. */
const REGISTER_BARS = 2;
const MIN_REGISTER_NOTES = 3;

/**
 * Keys, from version 4: ordinary comping, and the same two supporting choices
 * as the guitar. It clears the stretch of the bar another role has the
 * foreground in, and it gives up the comping slots the genre's order says the
 * guitar owns when both attack them. The coordinator says which, once both
 * have played.
 */
const keysComping: Policy = (snap, memory) => {
  const harmony = proposeHarmony(snap);
  return { ...passThrough("chords")(snap, memory)!, alternative: "clear", alternatives: ["clear", "yield"], ...(harmony ? { harmony } : {}) };
};

/**
 * Guitar: keep the chop. When keys own a slot both play it gives that slot up:
 * the stroke becomes a scratch and a grip ringing through it is shortened. It
 * clears the drummer's reserved window like keys do, and takes part in the
 * band's harmony like them.
 */
const guitar: Policy = (snap, memory) => {
  const harmony = proposeHarmony(snap);
  return { ...passThrough("guitar")(snap, memory)!, alternative: "clear", alternatives: ["clear", "yield"], ...(harmony ? { harmony } : {}) };
};

/**
 * Pad: hold the harmony. A note two chords share is held through the change.
 * When the player has been playing in a register, the pad lets the notes in it
 * go early. It clears a reserved window like the other compers.
 */
const pad: Policy = (snap, memory) => {
  const harmony = proposeHarmony(snap);
  const from = (snap.bar - REGISTER_BARS) * snap.bpb;
  const notes = snap.observations.filter((o) => o.onset >= from).map((o) => o.note);
  const register: [number, number] | undefined = notes.length >= MIN_REGISTER_NOTES ? [Math.min(...notes), Math.max(...notes)] : undefined;
  return { ...passThrough("pad")(snap, memory)!, alternative: "clear", alternatives: ["clear", "release", "sustain"], ...(register ? { register } : {}), ...(harmony ? { harmony } : {}) };
};

/**
 * Percussion: keep the subdivision, and leave out the accents the kit already
 * plays or has under a fill or a catch. What the kit plays is the drummer's to
 * agree first; the coordinator tells the percussion once it has.
 */
const percussion: Policy = (snap, memory) => ({ ...passThrough("percussion")(snap, memory)!, alternative: "thin" });

export const COMPING_POLICIES: Policies = { drums, bass, chords: keysComping, guitar, pad, percussion };
