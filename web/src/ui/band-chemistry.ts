import type { BarPlan } from "../core/engine";
import { DRUM } from "../core/groove";
import type { NoteEvent } from "../core/types";
import { gesture } from "./june-expression";

export type Reaction = { look: number; nod: number; grin: number };
type Turn = { who: "june" | "dom"; at: number; nodAt: number; strength: number };

const toms = new Set<number>([DRUM.tomHi, DRUM.tomMid, DRUM.tomLo]);

// Listen for syncopation shared by the kick and the bass, including swung
// offbeats. A walking line or a run of quiet ghost notes doesn't count.
function pocket(bass: NoteEvent[], drums: NoteEvent[]) {
  const kicks = drums.filter(e => e.note === DRUM.kick);
  let locks = 0, offbeats = 0, last = -Infinity;
  for (const note of bass) {
    if (note.vel < 60 || note.start - last < 0.19) continue;
    last = note.start;
    if (Math.abs(note.start - Math.round(note.start)) > 0.16) offbeats++;
    if (kicks.some(k => Math.abs(k.start - note.start) < 0.095)) locks++;
    if (locks >= 3 && offbeats >= 2) return note.start;
  }
}

// Schedule once on the audio clock. One musician notices something first,
// the other catches the look a little later. Durations stay readable even
// as the tempo changes. Sampling doesn't consume or retrigger a gesture.
export class BandChemistry {
  private turns: Turn[] = [];
  private inBreak = false;
  private nextGroove = -Infinity;
  private nextFill = -Infinity;

  commit(plan: BarPlan, timeAt: (beat: number) => number, beats: number) {
    const start = timeAt(0);
    // Keep the whole gesture across the early commit of the next bar.
    this.turns = this.turns.filter(t => t.at > start - 4);
    const together = plan.lineup.includes("drums") && plan.lineup.includes("bass");
    const playing = plan.layers.includes("drums") && plan.layers.includes("bass");
    const returning = this.inBreak && playing;
    this.inBreak = together && plan.kind === "play" && !playing;
    if (!together || plan.kind === "count_in") return;
    const drums = plan.events.filter(e => e.part === "drums" && e.vel > 0);
    const bass = plan.events.filter(e => e.part === "bass" && e.vel > 0).sort((a, b) => a.start - b.start);
    if (!drums.length || !bass.length) return;

    const turn = (who: Turn["who"], at: number, nodAt: number, strength = 1) => {
      this.turns.push({ who, at, nodAt, strength });
      this.nextGroove = Math.max(this.nextGroove, at + 8);
      this.nextFill = Math.max(this.nextFill, at + 2);
    };
    if (plan.kind === "ending") {
      // A roll has another crash after the tonic. Wait for the actual last hit.
      const hit = timeAt(Math.max(...drums.map(e => e.start), ...bass.map(e => e.start)));
      turn("dom", hit - 0.33, hit + 0.04);
      turn("june", hit - 0.12, hit + 0.26);
      return;
    }
    if (returning) {
      // The transport commits the return one beat ahead. June cues the
      // entrance, Dom answers on the downbeat and both go back to playing.
      const lead = Math.min(0.57, start - timeAt(-1));
      turn("june", start - lead, start - 0.09);
      turn("dom", start - lead * 0.63, start + 0.07, 0.88);
      return;
    }
    if (!playing) return;

    // The groove generator also plays short fills without a stinger tag.
    const tail = drums.filter(e => e.start >= beats - 1.5 && e.vel > 45 && (toms.has(e.note) || e.note === DRUM.snare));
    if (plan.stingers.includes("fill") || (tail.length >= 2 && tail.some(e => toms.has(e.note)))) {
      const hit = timeAt(beats);
      if (hit >= this.nextFill) {
        const first = tail.length ? Math.min(...tail.map(e => timeAt(e.start))) : timeAt(beats - 1);
        turn("dom", Math.max(first + 0.08, hit - 0.4), hit + 0.08);
        turn("june", hit + 0.02, hit + 0.51, 0.84);
        this.nextFill = hit + 5;
      }
      return;
    }
    const lock = pocket(bass, drums);
    if (lock !== undefined && timeAt(lock) >= this.nextGroove) {
      const at = timeAt(lock);
      turn("june", at + 0.07, at + 0.54);
      turn("dom", at + 0.35, at + 0.81, 0.82);
    }
  }

  sample(now: number) {
    const june: Reaction = { look: 0, nod: 0, grin: 0 };
    const dom: Reaction = { look: 0, nod: 0, grin: 0 };
    for (const turn of this.turns) {
      const face = turn.who === "june" ? june : dom;
      const age = now - turn.at;
      const nod = now - turn.nodAt;
      face.look = Math.max(face.look, turn.strength * gesture(age, 0.38, 0.44, 0.53));
      face.nod = Math.max(face.nod, turn.strength * gesture(nod + 0.15, 0.15, 0.02, 0.24));
      face.grin = Math.max(face.grin, turn.strength * gesture(age - 0.15, 0.23, 0.46, 0.5));
    }
    return { june, dom };
  }
}
