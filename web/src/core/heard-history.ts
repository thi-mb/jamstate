// The last bars as a neural musician hears them: the roles that sound on Stage,
// its own part (always, so its line carries on when it is muted) and the
// player. Dom and June each keep one; it is what their models are sent.

import type { CommittedBar } from "./engine";
import type { Observation } from "./musicians";
import type { NoteEvent, Part } from "./types";

/** How many bars in a row a neural musician holds on to what they last played while the server is late (a stalled connection), before the rules take over. */
export const HOLD_BARS = 3;

export interface HeardBar {
  bar: number;
  chord: string;
  /** The swing it was played with: the band's notes are on the straight grid, the player's are as they were played. */
  swing: number;
  bandEvents: NoteEvent[];
  playerEvents: NoteEvent[];
}

export class HeardHistory {
  readonly bars: HeardBar[] = [];

  constructor(
    private own: Part,
    private size = 4,
  ) {}

  /** Add a committed bar, and the player's notes the band had by its cutoff to whichever bars they fell in. */
  push({ ctx, byPart, heard, slots, observations, swing }: CommittedBar): void {
    const parts = new Set<Part>(heard);
    if (ctx.parts.includes(this.own)) parts.add(this.own);
    const bandEvents: NoteEvent[] = [];
    for (const p of parts) bandEvents.push(...(byPart[p] ?? []));
    this.bars.push({ bar: ctx.bar, chord: slots[0]?.chord ?? ctx.slots[0]?.chord.symbol ?? "N", swing, bandEvents, playerEvents: [] });
    if (this.bars.length > this.size) this.bars.shift();
    if (observations?.length) this.place(observations, ctx.bpb);
  }

  /** The player's notes in bar `bar`, once it is over: for when the musicians' policies are off and nobody observes for them. */
  observe(bar: number, notes: { start: number; dur: number; note: number; vel: number }[]): void {
    const at = notes.length ? this.bars.find((h) => h.bar === bar) : undefined;
    if (at) at.playerEvents = notes.map(({ start, dur, note, vel }) => ({ start, dur, note, vel, part: "player" }));
  }

  /** What a model server is sent: one list of notes per bar, oldest first. */
  payload(): { chord: string; swing: number; events: NoteEvent[] }[] {
    return this.bars.map((h) => ({ chord: h.chord, swing: h.swing, events: [...h.bandEvents, ...h.playerEvents] }));
  }

  private place(observations: readonly Observation[], bpb: number): void {
    for (const h of this.bars) {
      const start = h.bar * bpb;
      const end = start + bpb;
      const evs = observations
        .filter((o) => o.onset >= start && o.onset < end)
        .map((o): NoteEvent => ({ start: o.onset - start, dur: Math.max(0.05, Math.min(o.dur, end - o.onset)), note: o.note, vel: o.vel, part: "player" }));
      if (evs.length) h.playerEvents = evs;
    }
  }
}
