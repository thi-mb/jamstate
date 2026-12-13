import { Hand, TUNINGS, type Place } from "../core/fretboard";
import { clamp, type NoteEvent } from "../core/types";
import { ease } from "./june-expression";

// Fingertip offsets along the neck relative to the fretting palm.
export const fretOffsets = [0.234, 0.054, -0.124, -0.273];

export interface BassNote extends Place {
  time: number;
  end: number;
  force: number;
  finger: number; // Index through pinky, or -1 for an open string.
  pluck: 0 | 1;
  shift: number;
}

// Distances in the instrument's local coordinates, from bridge toward nut.
// Press just behind the wire. Keep the palm in place for an open string.
export function fretX(fret: number) {
  return -0.57 + 3.92 * 2 ** (-(fret - 0.22) / 12);
}

export class DomScore {
  private hand = new Hand(TUNINGS.bass.strings, 24);
  notes: BassNote[] = [];

  commit(events: NoteEvent[], timeAt: (start: number) => number, secondsPerBeat: number) {
    const cutoff = timeAt(0) - 2.5;
    this.notes = this.notes.filter((n) => n.end >= cutoff);
    const incoming = events.filter((e) => e.part === "bass" && e.vel > 0).sort((a, b) => a.start - b.start);
    for (const event of incoming) {
      const time = timeAt(event.start);
      const last = this.notes.at(-1);
      if (last && time - last.time < 0.025) continue;
      const place = this.hand.place(event.note);
      if (!place) continue;
      const { string, fret } = place;
      const position = fret ? clamp(Math.round(this.hand.pos), Math.max(1, fret - 3), fret) : this.hand.pos;
      this.hand.pos = position;
      const finger = fret ? fret - position : -1;
      const shift = fret ? fretX(fret) - fretOffsets[finger] : last?.shift ?? 2.69;
      this.notes.push({
        string, fret, finger, shift, time,
        end: time + event.dur * secondsPerBeat,
        force: event.vel / 127,
        pluck: last && last.pluck === 0 && time - last.time < 1.5 ? 1 : 0,
      });
    }
  }

  // All gestures run on audio time. Sample directly even after a skipped
  // frame. A new bar can be queued while the old note is still sounding.
  sample(now: number) {
    let before: BassNote | undefined, after: BassNote | undefined;
    for (const note of this.notes) {
      if (note.time > now) {
        after = note;
        break;
      }
      before = note;
    }
    const age = now - (before?.time ?? -Infinity);
    const lead = (after?.time ?? Infinity) - now;
    const gap = age + lead;
    const travel = Math.min(0.16, gap * 0.58);
    const mix = ease(1 - lead / travel);
    const settle = ease((now - (before?.end ?? -Infinity) - 0.25) / 0.5);
    const press = before ? (1 - ease((now - before.end) / 0.085)) * (1 - mix) : 0;
    const reach = ease(1 - lead / Math.min(0.08, gap * 0.42));
    // Contact, a short curl through the string, then a slower recovery.
    const stroke = Math.min(gap * 0.72, 0.205);
    const curl = ease(age / (0.28 * stroke));
    const recover = ease((age / stroke - 0.28) / 0.72);
    const pull = (curl - recover) * (0.42 + 0.58 * (before?.force ?? 0));
    const accent = (before?.force ?? 0) * ease(age / 0.06) * (1 - ease(age / 0.38));
    return { before, after, mix, settle, press, reach, touch: 1 - recover, pull, accent };
  }
}
