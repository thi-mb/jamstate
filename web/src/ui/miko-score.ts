import type { NoteEvent } from "../core/types";
import { ease } from "./june-expression";

export type Side = "L" | "R";
interface Strike {
  pitch: number;
  time: number;
  end: number;
  force: number;
  black: boolean;
  position: number;
}

interface Touch {
  note: Strike;
  finger: number;
  offset: number;
}
interface Grip {
  anchor: number;
  touches: Touch[];
}
interface Voicing {
  L: Grip;
  R: Grip;
  time: number;
  end: number;
  notes: Strike[];
  force: number;
  travel: number;
}

// E4 sits at the centre of Miko's 73-key piano. Measure along the keybed
// in white-key widths so a sharp lands halfway between its neighbours.
const octave = [0, 0.5, 1, 1.5, 2, 3, 3.5, 4, 4.5, 5, 5.5, 6];
export function keyPosition(pitch: number) {
  return 7 * (Math.floor(pitch / 12) - 5) + octave[pitch % 12] - 2;
}

const home = { L: -4, R: 2 };

// Work from thumb to pinky, allowing a half-key of sideways reach. Keep
// the short fingers on naturals and reserve the longer ones for sharps.
function grips(notes: Strike[], direction: number, previous: number) {
  if (!notes.length) return [{ anchor: previous, touches: [], cost: 0 }];
  const options: (Grip & { cost: number })[] = [];
  const touches: Touch[] = [];
  function place(anchor: number, first: number, cost: number) {
    const note = notes[touches.length];
    if (!note) {
      options.push({ anchor, touches: [...touches], cost });
      return;
    }
    for (let finger = first; finger < 5; finger++) {
      if (note.black && (finger === 0 || finger === 4)) continue;
      const offset = (note.position - anchor) * direction - finger;
      if (Math.abs(offset) > 0.5 || (finger === 0 && offset)) continue;
      touches.push({ note, finger, offset });
      place(anchor, finger + 1, cost + Math.abs(offset) + 0.1 * Math.abs(finger - 2));
      touches.pop();
    }
  }
  for (let distance = 0; distance <= 4.5; distance += 0.5) {
    place(notes[0].position - distance * direction, 0, 0);
  }
  return options;
}

function voice(notes: Strike[], last?: Voicing): Voicing {
  const time = notes[0].time;
  const end = Math.max(...notes.map(n => n.end));
  const left = last?.L.anchor ?? home.L, right = last?.R.anchor ?? home.R;
  const sorted = [...notes].sort((a, b) => a.pitch - b.pitch);
  let best = Infinity;
  let L: Grip = { anchor: left, touches: [] }, R: Grip = { anchor: right, touches: [] };
  // Evaluate the split as a pair. A resting hand can make room for a
  // solo line. The wrists must stay in the same order throughout a slide.
  for (let split = 0; split <= sorted.length; split++) {
    const low = grips(sorted.slice(0, split).reverse(), -1, left);
    const high = grips(sorted.slice(split), 1, right);
    for (const l of low) for (const r of high) {
      const a = l.touches.length ? l.anchor : Math.min(l.anchor, r.anchor - 1);
      const b = r.touches.length ? r.anchor : Math.max(r.anchor, l.anchor + 1);
      if (b - a < 1) continue;
      const movement = Math.abs(left - a) + Math.abs(right - b);
      const cost = l.cost + r.cost + 0.18 * movement + 0.45 * Math.abs(2 * split - sorted.length)
        + 0.07 * (Math.abs(a - home.L) + Math.abs(b - home.R));
      if (cost < best) {
        best = cost;
        L = { anchor: a, touches: l.touches };
        R = { anchor: b, touches: r.touches };
      }
    }
  }
  // An imported cluster may exceed the span of two hands. Keep the outer
  // voices under the fingers and let the entire keyboard still respond.
  if (!Number.isFinite(best) && sorted.length > 2) {
    const outer = voice([sorted[0], sorted[sorted.length - 1]], last);
    L = outer.L;
    R = outer.R;
  }
  const gap = time - (last?.notes.at(-1)?.time ?? -Infinity);
  const travel = Math.max(0.001, Math.min(0.21, gap * 0.72));
  return { time, end, notes, L, R, travel, force: Math.max(...notes.map(n => n.force)) };
}

export class MikoScore {
  chords: Voicing[] = [];

  commit(events: NoteEvent[], timeAt: (start: number) => number, secondsPerBeat: number) {
    const cutoff = timeAt(0) - 2.5;
    this.chords = this.chords.filter(c => c.end >= cutoff);
    const incoming = events.filter(e => e.part === "chords" && e.vel > 0 && e.note >= 28 && e.note <= 100)
      .sort((a, b) => a.start - b.start);
    let notes: Strike[] = [];
    const commit = () => this.chords.push(voice(notes, this.chords.at(-1)));
    for (const e of incoming) {
      const time = timeAt(e.start);
      // Plan the rolled chord together but keep each key's own clock.
      if (notes.length && (time - notes[0].time > 0.045 || notes.some(n => n.pitch === e.note))) {
        commit();
        notes = [];
      }
      const position = keyPosition(e.note);
      notes.push({
        pitch: e.note, time, end: time + e.dur * secondsPerBeat,
        force: e.vel / 127, position, black: !Number.isInteger(position),
      });
    }
    if (notes.length) commit();
  }

  sample(now: number) {
    let before: Voicing | undefined, after: Voicing | undefined;
    for (const chord of this.chords) {
      if (chord.time > now) {
        after = chord;
        break;
      }
      before = chord;
    }
    const age = now - (before?.time ?? -Infinity);
    const lead = (after?.time ?? Infinity) - now;
    // Lift before sliding and arrive just ahead of the fingers. The free
    // interval starts at the last rolled note, not the first.
    const travel = after?.travel ?? 0.21;
    const mix = ease((0.86 - lead / travel) / 0.65);
    const settle = ease((now - (before?.end ?? -Infinity) - 0.21) / 0.45);
    const hand = (side: Side) => {
      const start = (before?.[side].anchor ?? home[side]) * (1 - settle) + home[side] * settle;
      return start + ((after?.[side].anchor ?? home[side]) - start) * mix;
    };
    const depth = (note: Strike) => {
      const current = before?.notes.includes(note) ? before : undefined;
      const attack = Math.min(0.053, (current?.travel ?? travel) * 0.27);
      const down = ease(1 + (now - note.time) / attack);
      const up = ease((now - note.end) / 0.075);
      const release = current ? ease((1 - lead / travel) / 0.33) : 0;
      return down * (1 - Math.max(up, release));
    };
    const accent = before ? before.force * ease(age / 0.07) * (1 - ease(age / 0.34)) : 0;
    const pickup = Math.sin(Math.PI * mix) * (after?.force ?? 0) * (travel / 0.21);
    const pause = settle * ease((lead - 0.2) / 0.55);
    return { before, after, pickup, depth, accent, pause, L: hand("L"), R: hand("R") };
  }
}
