// The band's volume follows the player's, bar by bar. The bandleader hears a
// phrase at a time and answers after it: right for where the song goes, too
// late for a player who comes down for four bars, as the band got there when
// they were already back up. So right before each bar is prepared the engine
// reads how softly they play against their own usual, and the band stays under
// that, whatever level the leader has it at.

import { CHORD_SPREAD } from "./features";
import type { Observation } from "./musicians";

/**
 * Beats of playing it listens back over. On recorded jams a bar's worth says
 * best how loud the next bar will be: over more, the loud bar before still
 * covers the first soft one, and the band is a bar late.
 */
export const SOFT_BEATS = 4;
/** The player's usual is their louder playing: this far up the bars heard so far. */
const USUAL = 0.75;
/** Bars heard before there is a usual to compare with. */
const MIN_BARS = 4;
/** Softness starts at this share of their usual and is full at the other. */
const STARTS = 0.8;
const FULL = 0.4;

/** The band at full softness: its highest intensity (a level 1 groove) and how hard it plays what it plays. */
const SOFT_CEILING = 0.35;
const SOFT_TOUCH = 0.7;

/** The highest intensity the band plays at this softness (0 none, 1 full). */
export const softCeiling = (softness: number): number => 1 - (1 - SOFT_CEILING) * softness;
/** What its velocities are multiplied by. */
export const softTouch = (softness: number): number => 1 - (1 - SOFT_TOUCH) * softness;

export class SoftEar {
  private bars: number[] = [];
  private softness = 0;

  /** Before a bar: the player's notes in the last SOFT_BEATS. Returns 0 (as loud as they usually play, or louder) to 1, in tenths. */
  next(notes: readonly Observation[], sensitivity = 1): number {
    const loud = loudness(notes);
    // A rest isn't soft playing, nor is it loud: stay where they left it, and what to do about it is the leader's call.
    if (loud === null) return this.softness;
    this.bars.push(loud);
    if (this.bars.length < MIN_BARS) return this.softness;
    const usual = [...this.bars].sort((a, b) => a - b)[Math.floor(USUAL * (this.bars.length - 1))];
    const soft = ((STARTS - loud / usual) / (STARTS - FULL)) * sensitivity;
    return (this.softness = Math.round(10 * Math.min(1, Math.max(0, soft))) / 10);
  }
}

/**
 * How loud the notes are together, on the velocity scale: every attack's
 * loudest note, the loud ones counting most (RMS), as they do by ear. On a
 * recorded guitar this follows the string's real level (r = 0.94). Null under
 * two attacks: a held chord says nothing about how hard they play.
 */
function loudness(notes: readonly Observation[]): number | null {
  const attacks: number[] = [];
  let prev = -Infinity;
  for (const n of notes) {
    if (n.onset - prev > CHORD_SPREAD) attacks.push(n.vel);
    else attacks[attacks.length - 1] = Math.max(attacks[attacks.length - 1], n.vel);
    prev = n.onset;
  }
  return attacks.length < 2 ? null : Math.sqrt(attacks.reduce((s, v) => s + v * v, 0) / attacks.length);
}
