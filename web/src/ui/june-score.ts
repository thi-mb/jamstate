import { DRUM } from "../core/groove";
import type { NoteEvent } from "../core/types";

export type Voice = keyof typeof DRUM;
export type Hand = "L" | "R";
export type Stroke = { voice: Voice; time: number; force: number; hand?: Hand };
const voices = new Map<number, Voice>(Object.entries(DRUM).map(([voice, note]) => [note, voice as Voice]));
const timekeepers: Voice[] = ["hat", "openHat", "ride", "bell"];
const opposite = (side: Hand): Hand => (side === "L" ? "R" : "L");
export function ease(t: number): number {
  t = Math.max(0, Math.min(1, t));
  return t * t * (3 - 2 * t);
}

// In seconds on the audio clock. Keep the windup across bar lines, including
// notes that humanization pulled just ahead of a downbeat.
export class JuneScore {
  strokes: Stroke[] = [];

  commit(events: NoteEvent[], timeAt: (start: number) => number): void {
    // At 40 BPM the next bar can commit 1.6 s early. Keep the full
    // previous rebound and return to rest before dropping its stroke.
    const cutoff = timeAt(0) - 2.5;
    this.strokes = this.strokes.filter((h) => h.time >= cutoff);
    const incoming: Stroke[] = [];
    for (const e of events) {
      const voice = voices.get(e.note);
      if (e.part === "drums" && voice) incoming.push({ voice, time: timeAt(e.start), force: e.vel / 127 });
    }
    incoming.sort((a, b) => a.time - b.time);
    const last: Partial<Record<Hand, Stroke>> = {};
    for (const h of this.strokes) if (h.hand) last[h.hand] = h;
    for (const hit of incoming) {
      const { voice, time } = hit;
      if (voice === "kick" || voice === "pedalHat") continue;
      // Layered claps and snares get one physical stroke, but both pads react.
      if (voice === "clap" && incoming.some((h) => h.voice === "snare" && Math.abs(h.time - time) < 0.045)) continue;
      // Right hand crosses over to the hats and leads on the ride. Keep it
      // free between cymbal notes, even for a syncopated ghost on the snare.
      const lead = timekeepers.includes(voice);
      let hand: Hand = lead || voice === "tomHi" || voice === "tomLo" ? "R" : "L";
      const other = opposite(hand);
      const gap = time - (last[hand]?.time ?? -Infinity);
      const free = time - (last[other]?.time ?? -Infinity);
      const reserved = other === "R" && incoming.some((h) => timekeepers.includes(h.voice) && Math.abs(h.time - time) < 0.18);
      const roll = voice !== "crash" && voice !== "tomLo" && gap < 0.19;
      if (!lead && !reserved && free > 0.06 && (gap < 0.06 || roll)) hand = other;
      if (time - (last[hand]?.time ?? -Infinity) < 0.04) continue;
      hit.hand = hand;
      last[hand] = hit;
    }
    this.strokes.push(...incoming);
    this.strokes.sort((a, b) => a.time - b.time);
  }

  // Select by time, never by the number of frames rendered. A suspended tab
  // resumes at the current phrase without replaying a backlog of hits.
  hand(side: Hand, now: number) {
    let before: Stroke | undefined;
    let after: Stroke | undefined;
    for (const hit of this.strokes) {
      if (hit.hand !== side) continue;
      if (hit.time > now) {
        after = hit;
        break;
      }
      before = hit;
    }
    const since = now - (before?.time ?? -Infinity);
    const until = (after?.time ?? Infinity) - now;
    const span = since + until;
    const travel = Math.min(0.38, span);
    const mix = ease(1 - until / travel);
    // Keep time over the cymbal through slower quarter notes. One continuous
    // rebound leads into the next accent, with a shorter, quicker downstroke.
    if (before && after && timekeepers.includes(before.voice) && timekeepers.includes(after.voice) && span < 1) {
      const phase = since / span;
      const crest = 0.54 + 0.18 * ease((span - 0.12) / 0.42);
      const arc = phase < crest ? ease(phase / crest) : ease((1 - phase) / (1 - crest));
      const force = 0.22 * before.force + 0.78 * after.force;
      const room = 1 - Math.exp(-span / 0.28);
      const lift = arc * room * (0.16 + 1.18 * force ** 1.65);
      return { before, after, mix, lift, settle: 0 };
    }

    const settle = ease((since - 0.31) / 0.42) * ease((until - 0.13) / 0.25);
    const rebound = before ? before.force * (1 - ease(since / 0.31)) : 0;
    const windup = after ? after.force * (1 - ease(until / 0.35)) : 0;
    const lift =
      Math.min(ease(since / Math.min(0.12, span * 0.45)), ease(until / Math.min(0.13, span * 0.55))) *
      Math.max(rebound, windup) *
      Math.min(1, span / 0.23);
    return { before, after, mix, lift, settle };
  }

  last(now: number): Partial<Record<Voice, Stroke>> {
    const hits: Partial<Record<Voice, Stroke>> = {};
    for (const hit of this.strokes) {
      if (hit.time > now) break;
      hits[hit.voice] = hit;
    }
    return hits;
  }
}
