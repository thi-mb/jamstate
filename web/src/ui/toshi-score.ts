import { GUITAR_STRINGS, type Place } from "../core/fretboard";
import { clamp, type NoteEvent } from "../core/types";
import { ease } from "./june-expression";

interface Pick {
  pitch: number;
  time: number;
  end: number;
  force: number;
}

interface Touch extends Place, Pick {
  finger: number; // index through little, -1 for an open string
  x: number;
}

export interface Stroke {
  time: number;
  end: number;
  force: number;
  up: boolean;
  notes: Touch[];
  wrist: number;
  height: number;
}

// Old Plum, in guitar-local Blender coordinates. The strings narrow
// toward the nut. Row zero is the high E, as in the fretboard view.
export const fretX = (fret: number) => -0.237 + 2.706 * 2 ** (-fret / 12);
export const stringZ = (row: number, x: number) => (row - 2.5) * (0.044 - 0.0125 * (x + 0.237) / 2.706);
const offsets = [0.248, 0.122, -0.004, -0.125];
const home = 1.814;

// Search string assignments low to high. Then fit the fingers along the
// neck, leaving a finger free between widely spaced notes. Prefer small
// shifts over racing back to the nut for every chord.
function grip(picks: Pick[], previous: number) {
  let best = Infinity;
  let result: { notes: Touch[]; wrist: number; height: number } | undefined;
  const notes: Touch[] = [];
  function fit() {
    const pressed = notes.filter(n => n.fret).sort((a, b) => a.fret - b.fret || b.string - a.string);
    if (pressed.length > 4) return;
    for (const note of pressed) {
      const same = pressed.filter(n => n.fret === note.fret);
      const space = fretX(note.fret - 1) - fretX(note.fret);
      note.x = fretX(note.fret) + space * (same.length === 1 ? 0.2 : 0.8 - 0.64 * same.indexOf(note) / (same.length - 1));
    }
    const skipped = notes[0].string - notes.at(-1)!.string + 1 - notes.length;
    function assign(i: number, start: number) {
      if (i < pressed.length) {
        for (let finger = start; finger <= 4 - pressed.length + i; finger++) {
          pressed[i].finger = finger;
          assign(i + 1, finger + 1);
        }
        return;
      }
      const positions = pressed.map(n => n.x - offsets[n.finger]);
      const wrist = positions.length ? positions.reduce((a, b) => a + b) / positions.length : previous;
      const stretch = positions.reduce((sum, p) => sum + (p - wrist) ** 2, 0);
      const cost = 110 * stretch + 0.85 * Math.abs(wrist - previous) + 0.33 * Math.abs(wrist - 1.46)
        + 0.115 * skipped + 0.11 * (notes.length - pressed.length);
      if (cost >= best) return;
      best = cost;
      const height = pressed.length ? pressed.reduce((sum, n) => sum + stringZ(n.string, n.x), 0) / pressed.length * 0.55 : 0;
      result = { notes: notes.map(n => ({ ...n })), wrist, height };
    }
    assign(0, 0);
  }
  function place(i: number, row: number) {
    if (i === picks.length) return fit();
    for (let string = row; string >= picks.length - i - 1; string--) {
      const fret = picks[i].pitch - GUITAR_STRINGS[string];
      if (fret < 0 || fret > 22) continue;
      notes.push({ ...picks[i], string, fret, finger: -1, x: fretX(fret) });
      place(i + 1, string - 1);
      notes.pop();
    }
  }
  place(0, 5);
  // Unplayable imported clusters still get one brush across the outside voices.
  if (!result && picks.length > 1) {
    picks = picks.length > 2 ? [picks[0], picks.at(-1)!] : [picks[0]];
    place(0, 5);
  }
  return result;
}

const mix = (a: number, b: number, t: number) => a + (b - a) * t;

// One smooth crossing per stroke, centred on the sounding strings.
// Shorten the arc in fast passages and on ghost notes. Recover clear of
// the strings when two consecutive strokes run in the same direction.
function brush(hit: Stroke, dt: number, gap: number) {
  const radius = Math.min(0.105, Math.max(0.001, gap * 0.43));
  const distance = Math.abs(dt);
  if (distance >= radius + 0.24) return { sweep: 0, touch: 0 };
  const first = hit.notes[0].string, last = hit.notes.at(-1)!.string;
  const center = stringZ((first + last) / 2, 0.112) + 0.059;
  const width = (first - last) * 0.022 + (0.055 + 0.21 * hit.force ** 1.7) * (radius / 0.105);
  const sweep = (hit.up ? 1 : -1) * width * Math.sin(Math.PI / 2 * clamp(dt / radius, -1, 1));
  const touch = 1 - ease(distance / radius);
  return { sweep: (center + sweep) * (1 - ease((distance - radius) / 0.24)), touch };
}

export class ToshiScore {
  strokes: Stroke[] = [];

  commit(events: NoteEvent[], timeAt: (beat: number) => number, secondsPerBeat: number) {
    const cutoff = timeAt(0) - 2.5;
    this.strokes = this.strokes.filter(s => s.end >= cutoff);
    const incoming = events.filter(e => e.part === "guitar" && e.vel > 0 && e.note >= 40 && e.note <= 86)
      .sort((a, b) => a.start - b.start);
    let picks: Pick[] = [];
    const flush = () => {
      const last = this.strokes.at(-1);
      const time = picks[0].time;
      const up = picks.length > 1 && picks.at(-1)!.time > time
        ? picks[0].pitch > picks.at(-1)!.pitch
        : !!last && !last.up && time - last.time < 0.29;
      const shape = grip(picks.sort((a, b) => a.pitch - b.pitch), last?.wrist ?? home);
      if (shape) this.strokes.push({
        ...shape, time, up, end: Math.max(...picks.map(p => p.end)), force: Math.max(...picks.map(p => p.force)),
      });
      picks = [];
    };
    for (const event of incoming) {
      const time = timeAt(event.start);
      // A doubled unison at exactly the same onset is one contact.
      // A repeated pick, even within the roll window, needs another stroke.
      const same = picks.find(p => p.pitch === event.note);
      if (same?.time === time) continue;
      if (picks.length && (time - picks[0].time > 0.035 || same)) flush();
      picks.push({ time, end: time + event.dur * secondsPerBeat, pitch: event.note, force: event.vel / 127 });
    }
    if (picks.length) flush();
  }

  sample(now: number) {
    let i = 0;
    while (i < this.strokes.length && this.strokes[i].time <= now) i++;
    const before = i > 0 ? this.strokes[i - 1] : undefined, after = this.strokes.at(i);
    const age = now - (before?.time ?? -Infinity);
    const lead = (after?.time ?? Infinity) - now;
    const gap = age + lead;
    const previous = before ? before.time - (this.strokes[i - 2]?.time ?? -Infinity) : Infinity;
    const next = after ? (this.strokes[i + 1]?.time ?? Infinity) - after.time : Infinity;
    const a = before && brush(before, age, Math.min(previous, gap));
    const b = after && brush(after, -lead, Math.min(next, gap));
    const sweep = a && b
      ? mix(a.sweep, b.sweep, ease(0.5 + (age - lead) / Math.min(0.34, gap)))
      : a?.sweep ?? b?.sweep ?? 0;
    const touch = Math.max(a?.touch ?? 0, b?.touch ?? 0);
    const accent = (before?.force ?? 0) * ease(age / 0.047) * (1 - ease(age / 0.32));
    const travel = Math.min(0.205, gap * 0.8);
    const shift = ease((travel - lead) / (travel * 0.94));
    const release = before ? ease((now - before.end) / 0.27) : 1;
    const lift = release * (1 - shift);
    const resting = before ? mix(before.wrist, home, ease((now - before.end - 0.35) / 0.45)) : home;
    const wrist = mix(resting, after?.wrist ?? home, shift);
    const height = mix(before?.height ?? 0, after?.height ?? 0, shift) * (1 - lift);
    return { before, after, shift, lift, wrist, height, sweep, touch, accent };
  }
}
