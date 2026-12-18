import type { BarPlan } from "../core/engine";
import { CHORD_SPREAD } from "../core/features";
import { DRUM } from "../core/groove";

export function ease(t: number): number {
  t = Math.max(0, Math.min(1, t));
  return t * t * (3 - 2 * t);
}

// A gesture has a pickup, a moment to read it, and a slower release.
// Keep the age and all three durations in the same clock units.
export function gesture(age: number, rise: number, hold: number, fall: number) {
  return ease(age / rise) * ease((rise + hold + fall - age) / fall);
}

type Note = { start: number; end: number; note: number; vel: number };
type Cue = { at: number; change: boolean; fill: boolean; build: number; solo: boolean };

// Sample the same performance when seeking, skipping frames or rendering a
// scheduled player. Only the band can anticipate its own upcoming events.
export class JuneExpression {
  private notes: Note[] = [];
  private hits: { beat: number; accent: number }[] = [];
  private cues: Cue[] = [];
  private firstBeat = -Infinity;

  commit(plan: BarPlan, start: number, beats: number) {
    const cutoff = start - 12;
    this.notes = this.notes.filter((n) => n.end >= cutoff);
    this.hits = this.hits.filter((h) => h.beat >= cutoff);
    this.cues = this.cues.filter((c) => c.at >= cutoff);
    if (plan.kind === "count_in") this.firstBeat = start + beats;
    for (const e of plan.events) {
      if (e.part !== "drums") continue;
      const weight = e.note === DRUM.crash ? 1 : e.note === DRUM.snare || e.note === DRUM.kick ? 0.64 : 0;
      this.hits.push({ beat: start + e.start, accent: weight * (e.vel / 127) ** 2 });
    }
    const solo = plan.solo?.part === "drums" ? plan.solo : null;
    const fill = plan.stingers.includes("fill") || plan.kind === "ending";
    const change = plan.barInSection + 1 === plan.sectionBars || (!!solo && solo.bar + 1 === solo.of);
    const build = plan.stingers.includes("riser") ? 1 : Math.max(0, Math.min(1, (plan.target - plan.intensity) * 3));
    this.cues.push({ at: start + beats, change, fill, build, solo: !!solo });
  }

  note(beat: number, pitch: number, vel: number) {
    // A retrigger releases the previous note. Audio detections can arrive
    // slightly out of order, and simulated notes may already be queued.
    for (const n of this.notes) {
      if (n.note === pitch && n.start <= beat && n.end === Infinity) n.end = Math.max(n.start, beat);
    }
    if (!vel || beat < this.firstBeat) return;
    this.notes.push({ start: beat, note: pitch, vel, end: Infinity });
    this.notes.sort((a, b) => a.start - b.start);
  }

  sample(beat: number) {
    let accent = 0,
      cue = 0,
      tension = 0,
      release = 0,
      fill = 0;
    for (const h of this.hits) {
      accent = Math.max(accent, h.accent * gesture(beat - h.beat + 0.06, 0.18, 0, 0.46));
    }
    for (const c of this.cues) {
      const t = beat - c.at;
      if (c.change || c.fill) cue = Math.max(cue, gesture(t + 1.65, 0.48, 0.48, 0.65));
      release = Math.max(release, (c.change || c.fill ? 1 : c.build) * gesture(t, 0.22, 0.19, 1.16));
      if (c.fill || c.solo) fill = Math.max(fill, gesture(t + 1, 0.34, 0.42, 0.48));
      tension = Math.max(tension, c.build * gesture(t + 2, 1.45, 0.28, 0.47));
    }

    let listen = 0,
      pocket = 0,
      groove = 0,
      reply = 0,
      pocketReply = 0,
      quiet = 0;
    let previous = -Infinity,
      end = -Infinity,
      attacks = 0,
      matched = 0,
      locked = false,
      lastMatch = -Infinity;
    // A player returning mid-gesture should catch the tail of the nod.
    const acknowledge = (until: number) => {
      const fade = ease(1 - (beat - until) / 0.46);
      quiet = Math.max(quiet, gesture(until - end - 1.4, 0.9, 1.4, 1.7) * fade);
      if (attacks < 3) return;
      const nod = gesture(until - end - 0.65, 0.42, 0.36, 0.8);
      reply = Math.max(reply, nod * fade);
      if (locked) pocketReply = Math.max(pocketReply, nod * fade);
    };
    for (const n of this.notes) {
      if (n.start > beat) break;
      // End a phrase on actual release, never between strummed strings
      // or in the middle of a sustained chord.
      acknowledge(n.start);
      const gap = n.start - end;
      if (gap > 1.3) {
        attacks = 0;
        matched = 0;
        locked = false;
      }
      if (n.start - previous > CHORD_SPREAD) {
        const age = beat - n.start;
        attacks++;
        if (attacks === 1) listen = Math.max(listen, gesture(age - 0.08, 0.4, 0.34, 0.75));
        // Compare with the sounded pattern, including swing and humanization.
        const together = n.start - lastMatch > 0.19 && this.hits.some((h) => Math.abs(h.beat - n.start) < 0.095);
        if (together) {
          matched = n.start - lastMatch > 1.55 ? 1 : matched + 1;
          lastMatch = n.start;
          if (matched >= 3) {
            locked = true;
            pocket = Math.max(pocket, gesture(age, 0.36, 0.6, 1.15));
          }
          if (matched === 5 && n.vel >= 78) {
            groove = Math.max(groove, gesture(age, 0.34, 0.39, 0.8));
          }
        }
      }
      previous = n.start;
      end = Math.max(end, n.end);
    }
    acknowledge(beat);
    return { accent, cue, tension, release, fill, listen, pocket, groove, reply, pocketReply, quiet };
  }
}
