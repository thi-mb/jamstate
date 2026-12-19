import type { BarPlan } from "../core/engine";
import { DRUM } from "../core/groove";
import type { NoteEvent, Part } from "../core/types";
import { gesture } from "./june-expression";

type Seat = "drums" | "bass" | "chords" | "guitar";
export type Reaction = { look: number; nod: number; grin: number; target?: Seat };
type Turn = { who: Seat; target: Seat; at: number; nodAt: number; strength: number };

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

// Hear two shared attacks in a syncopated comping pattern. A rolled
// chord counts once, even when every pitch lands close to the bass.
function compLock(comp: NoteEvent[], partner: NoteEvent[], requireSyncopation = true) {
  let last = -Infinity, locks = 0, syncopated = false;
  for (const e of comp) {
    if (e.vel < 55 || e.start - last < 0.18) continue;
    last = e.start;
    if (Math.abs(e.start - Math.round(e.start)) > 0.16) syncopated = true;
    if (!partner.some(b => b.vel >= 60 && Math.abs(e.start - b.start) < 0.095)) continue;
    locks++;
    if (locks >= 2 && (syncopated || !requireSyncopation)) return e.start;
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
  private nextSection = -Infinity;
  private nextGuitar = -Infinity;
  private lastPartner?: Seat;

  commit(plan: BarPlan, timeAt: (beat: number) => number, beats: number) {
    const start = timeAt(0);
    // Keep the whole gesture across the early commit of the next bar.
    this.turns = this.turns.filter(t => t.at > start - 4);
    const together = plan.lineup.includes("drums") && plan.lineup.includes("bass");
    const playing = plan.layers.includes("drums") && plan.layers.includes("bass");
    const returning = this.inBreak && playing;
    this.inBreak = together && plan.kind === "play" && !playing;
    if (plan.kind === "count_in") return;
    const notes = (part: Seat) => plan.lineup.includes(part)
      ? plan.events.filter(e => e.part === part && e.vel > 0).sort((a, b) => a.start - b.start)
      : [];
    const drums = notes("drums"), bass = notes("bass"), keys = notes("chords"), guitar = notes("guitar");
    const turn = (who: Seat, target: Seat, at: number, nodAt: number, strength = 1) => {
      this.turns.push({ who, target, at, nodAt, strength });
      this.nextGroove = Math.max(this.nextGroove, at + 8);
      this.nextFill = Math.max(this.nextFill, at + 2);
    };
    if (plan.kind === "ending") {
      // A roll has another crash after the tonic. Wait for the actual last hit.
      const voices = { drums, bass, chords: keys, guitar };
      const active = (Object.keys(voices) as Seat[]).filter(seat => voices[seat].length);
      if (active.length < 2) return;
      const hit = timeAt(Math.max(...active.map(seat => voices[seat].at(-1)!.start)));
      const finish = (who: Seat, lead: number, delay: number, ...partners: Seat[]) => {
        const target = partners.find(seat => voices[seat].length);
        if (voices[who].length && target) turn(who, target, hit - lead, hit + delay);
      };
      finish("chords", 0.48, 0.14, "drums", "bass", "guitar");
      finish("bass", 0.33, 0.04, "drums", "chords", "guitar");
      finish("drums", keys.length ? 0.42 : 0.12, 0.26, "chords", "bass", "guitar");
      finish("guitar", 0.39, 0.19, "drums", "bass", "chords");
      return;
    }
    if (returning && drums.length && bass.length) {
      // The transport commits the return one beat ahead. June cues the
      // entrance, Dom answers on the downbeat and both go back to playing.
      const lead = Math.min(0.57, start - timeAt(-1));
      turn("drums", "bass", start - lead, start - 0.09);
      turn("bass", "drums", start - lead * 0.63, start + 0.07, 0.88);
      return;
    }
    // June gives Miko a head start on the next section. Leave some
    // boundaries to Dom and June's usual fill exchange.
    const boundary = timeAt(beats);
    if (keys.length && drums.length && plan.barInSection + 1 === plan.sectionBars &&
        boundary >= Math.max(this.nextSection, this.nextFill)) {
      const lead = Math.min(0.85, boundary - start);
      turn("drums", "chords", boundary - lead, boundary - 0.24);
      turn("chords", "drums", boundary - 0.65 * lead, boundary + 0.04);
      this.nextSection = boundary + 18;
      return;
    }
    // Toshi catches a backbeat or a shared syncopation. Let a different
    // player answer next time, and leave room for the trio's own exchanges.
    const ready = Math.max(this.nextGroove, this.nextGuitar);
    if (guitar.length && boundary >= ready) {
      const cues: [Seat, number | undefined][] = [
        ["drums", compLock(guitar, drums.filter(e => e.note === DRUM.snare), false)],
        ["bass", compLock(guitar, bass)],
        ["chords", compLock(guitar, keys)],
      ];
      const eligible = cues.filter((cue): cue is [Seat, number] => cue[1] !== undefined && timeAt(cue[1]) >= ready);
      const cue = eligible.find(([seat]) => seat !== this.lastPartner) ?? eligible[0];
      if (cue) {
        const [partner, onset] = cue;
        const at = timeAt(onset);
        turn("guitar", partner, at + 0.03, at + 0.46);
        turn(partner, "guitar", at + 0.29, at + 0.71, 0.93);
        this.lastPartner = partner;
        this.nextGuitar = at + 15;
        return;
      }
    }
    if (keys.length && bass.length) {
      const lock = compLock(keys, bass);
      if (lock !== undefined && timeAt(lock) >= this.nextGroove) {
        const at = timeAt(lock);
        turn("chords", "bass", at + 0.03, at + 0.52);
        turn("bass", "chords", at + 0.31, at + 0.79);
        return;
      }
    }
    if (!playing || !drums.length || !bass.length) return;

    // The groove generator also plays short fills without a stinger tag.
    const tail = drums.filter(e => e.start >= beats - 1.5 && e.vel > 45 && (toms.has(e.note) || e.note === DRUM.snare));
    if (plan.stingers.includes("fill") || (tail.length >= 2 && tail.some(e => toms.has(e.note)))) {
      const hit = timeAt(beats);
      if (hit >= this.nextFill) {
        const first = tail.length ? Math.min(...tail.map(e => timeAt(e.start))) : timeAt(beats - 1);
        turn("bass", "drums", Math.max(first + 0.08, hit - 0.4), hit + 0.08);
        turn("drums", "bass", hit + 0.02, hit + 0.51, 0.84);
        this.nextFill = hit + 5;
      }
      return;
    }
    const lock = pocket(bass, drums);
    if (lock !== undefined && timeAt(lock) >= this.nextGroove) {
      const at = timeAt(lock);
      turn("drums", "bass", at + 0.07, at + 0.54);
      turn("bass", "drums", at + 0.35, at + 0.81, 0.82);
    }
  }

  // The reply can land a bar later than the look that started it.
  exchanging(a: Seat, b: Seat, start: number, end: number) {
    return this.turns.some(t => t.at < end && t.nodAt >= start &&
      ((t.who === a && t.target === b) || (t.who === b && t.target === a)));
  }

  sample(now: number, audible: (part: Part) => boolean = () => true) {
    const june: Reaction = { look: 0, nod: 0, grin: 0 };
    const dom: Reaction = { look: 0, nod: 0, grin: 0 };
    const miko: Reaction = { look: 0, nod: 0, grin: 0 };
    const toshi: Reaction = { look: 0, nod: 0, grin: 0 };
    const seats = { drums: june, bass: dom, chords: miko, guitar: toshi };
    for (const turn of this.turns) {
      if (!audible(turn.who) || !audible(turn.target)) continue;
      const face = seats[turn.who];
      const age = now - turn.at;
      const nod = now - turn.nodAt;
      const look = turn.strength * gesture(age, 0.38, 0.44, 0.53);
      if (look > face.look) {
        face.look = look;
        face.target = turn.target;
      }
      face.nod = Math.max(face.nod, turn.strength * gesture(nod + 0.15, 0.15, 0.02, 0.24));
      face.grin = Math.max(face.grin, turn.strength * gesture(age - 0.15, 0.23, 0.46, 0.5));
    }
    return { june, dom, miko, toshi };
  }
}
