import type { PerspectiveCamera } from "three";
import type { BarPlan } from "../core/engine";
import { DRUM } from "../core/groove";
import type { Part } from "../core/types";
import type { BandChemistry } from "./band-chemistry";
import { ease } from "./june-expression";

export type CameraMode = "fixed" | "flow" | "cinematic";
type Seat = "guitar" | "drums" | "bass" | "chords";
type Point = [number, number, number];
interface Shot {
  eye: Point;
  target: Point;
  fov: number;
  travel: Point;
  subjects: Seat[];
}

// In Side B world coordinates. Keep the lens and point of interest fixed
// during each take. Only move the camera, so the background has parallax.
const shots = {
  wide: { eye: [0, 10.9, 34.5], target: [0, 3, 1], fov: 20, travel: [0.85, -0.9, -2.85], subjects: [] },
  left: { eye: [-4.35, 6.4, 11], target: [-4.14, 3.71, 1.64], fov: 33, travel: [0.74, -0.32, -0.34], subjects: ["guitar", "drums"] },
  right: { eye: [4.18, 5.5, 12.77], target: [3.74, 3.83, 2.51], fov: 35, travel: [0.72, 0.35, -0.35], subjects: ["bass", "chords"] },
  toshi: { eye: [-2.55, 4.7, 10.5], target: [-5.03, 4.28, 3.43], fov: 33, travel: [-0.56, -0.35, -0.28], subjects: ["guitar"] },
  june: { eye: [-2.62, 6.75, 5.2], target: [-2.3, 3.08, -0.87], fov: 39, travel: [0.72, -0.36, -0.18], subjects: ["drums"] },
  dom: { eye: [3.56, 5.76, 10.46], target: [1.61, 4.54, 3.22], fov: 37, travel: [-0.95, 0.32, -0.25], subjects: ["bass"] },
  miko: { eye: [4.58, 5.25, 7.7], target: [6.29, 3.85, 1.4], fov: 35, travel: [0.64, 0.43, -0.27], subjects: ["chords"] },
  frets: { eye: [-3.55, 5.89, 7.65], target: [-5.46, 3.17, 3.94], fov: 30, travel: [-0.56, 0.32, 0], subjects: ["guitar"] },
  kit: { eye: [-3.3, 7, 4.8], target: [-2.35, 3.05, -0.74], fov: 39, travel: [0.64, 0.85, -0.56], subjects: ["drums"] },
  strings: { eye: [0.8, 6.55, 8.45], target: [1.71, 3.83, 3.56], fov: 32, travel: [0.83, -0.38, 0.28], subjects: ["bass"] },
  keys: { eye: [8.25, 7.49, 5.7], target: [5.73, 3.56, 1.22], fov: 32, travel: [0.47, 0.31, -0.26], subjects: ["chords"] },
} satisfies Record<string, Shot>;

export type Angle = keyof typeof shots;
export type CameraFrame = { angle: Angle; travel: number };
export const fixed: CameraFrame = { angle: "wide", travel: 0 };

export function placeCamera(camera: PerspectiveCamera, frame: CameraFrame) {
  const { eye, target, fov, travel } = shots[frame.angle];
  camera.position.set(...eye);
  camera.position.x += travel[0] * frame.travel;
  camera.position.y += travel[1] * frame.travel;
  camera.position.z += travel[2] * frame.travel;
  camera.lookAt(...target);
  if (camera.fov !== fov) {
    camera.fov = fov;
    camera.updateProjectionMatrix();
  }
  const { x, y, z } = camera.position;
  return Math.hypot(x - target[0], y - target[1], z - target[2]);
}

const portraits = { guitar: "toshi", drums: "june", chords: "miko", bass: "dom" } as const;
const details = { guitar: "frets", drums: "kit", bass: "strings", chords: "keys" } as const;
const seats = Object.keys(portraits) as Seat[];
const toms = new Set<number>([DRUM.tomHi, DRUM.tomMid, DRUM.tomLo]);
type Pair = "left" | "right";

interface Take {
  angle: Angle;
  start: number;
  locked: boolean;
}

// The transport commits the coming bar early. Keep the previous take
// available until the audible downbeat, including when the tempo changes.
class Edit {
  private takes: Take[] = [];
  private featured = new Map<Seat, number>();
  private lastPair?: Pair;
  private lastSingle = new Map<Seat, Angle>();

  constructor(private cinematic: boolean) {}

  commit(plan: BarPlan, start: number, phrase: number, active: Seat[], fill: boolean, exchange?: Pair) {
    const last = this.takes.at(-1);
    const elapsed = start - (last?.start ?? -Infinity);
    const cut = (angle: Angle, locked = false) => {
      if (last?.angle === angle && last.locked === locked) return;
      this.takes = [...this.takes.slice(-2), { start, angle, locked }];
      for (const seat of shots[angle].subjects) this.featured.set(seat, start);
      if (angle === "left" || angle === "right") this.lastPair = angle;
      else if (angle !== "wide") this.lastSingle.set(shots[angle].subjects[0], angle);
    };

    // The player's turn in a trade, or leading the harmony in Follow Me.
    if (plan.kind !== "play" || plan.liveHarmony || (plan.trading && !plan.solo) || !active.length) {
      return cut("wide", true);
    }
    const solo = plan.solo;
    const lead = active.find(p => p === solo?.part);
    if (lead && solo) {
      const close = this.cinematic && solo.of > 1 && solo.bar >= solo.of / 2;
      return cut(close ? details[lead] : portraits[lead]);
    }
    if (active.length === 1) return cut(portraits[active[0]]);
    if (!last || last.locked) return cut("wide");

    const canHold = shots[last.angle].subjects.every(p => active.includes(p));
    const minHold = this.cinematic ? 1.55 : 3.1;
    if (canHold && elapsed < minHold) return;
    if (plan.barInSection === 0) return cut("wide");
    // See June's windup before the toms arrive, even for untagged fills.
    if (fill && active.includes("drums")) return cut(this.cinematic ? "kit" : "june");

    const offset = plan.barInSection % phrase;
    if (offset === 0) return cut("wide");
    // After a close-up, spend longer back with the band unless there's
    // something to catch. A steady groove needs room between cuts.
    const linger = this.cinematic ? Math.floor(plan.barInSection / phrase) % 2 === 1 : this.featured.size > 0;
    if (linger && last.angle === "wide" && !exchange && elapsed < minHold * 2) return;
    if (!this.cinematic) {
      // Flow stays in the room for the first half of a phrase, then
      // holds a two-shot through the response.
      if (offset < phrase / 2) return cut("wide");
      if (last.angle !== "wide" && canHold) return;
    }
    // Frame an actual glance when we can. Otherwise vary the side of the
    // room and the scale of returning players' shots between phrases.
    const together = (pair: Pair) => shots[pair].subjects.every(s => active.includes(s));
    if (exchange && together(exchange)) return cut(exchange);
    if (!this.cinematic || offset === 1) {
      const pair = this.lastPair === "left" ? "right" : "left";
      if (together(pair)) return cut(pair);
    }
    const seen = (seat: Seat) => this.featured.get(seat) ?? -Infinity;
    const focus = active.reduce((a, b) => seen(a) <= seen(b) ? a : b);
    const prior = this.lastSingle.get(focus);
    const close = this.cinematic && (prior ? prior === portraits[focus] : offset % 2 === 0);
    cut(close ? details[focus] : portraits[focus]);
  }

  sample(now: number, audible: (part: Part) => boolean): CameraFrame {
    let take: Take | undefined;
    for (const t of this.takes) if (t.start <= now) take = t;
    if (!take || take.locked || !shots[take.angle].subjects.every(audible)) return fixed;
    const progress = (now - take.start) / (this.cinematic ? 4 : 8);
    return { angle: take.angle, travel: ease(progress) };
  }
}

export class CameraScore {
  private flow = new Edit(false);
  private cinematic = new Edit(true);

  commit(plan: BarPlan, start: number, beats: number, phraseBars: number, chemistry?: BandChemistry) {
    const active = seats.filter(p => plan.lineup.includes(p) && plan.events.some(e => e.part === p && e.vel > 0));
    const fill = plan.stingers.includes("fill") || plan.events.some(e =>
      e.part === "drums" && e.vel > 45 && e.start >= beats - 1.5 && toms.has(e.note));
    const end = start + beats * 60 / plan.bpm;
    const exchange = chemistry?.exchanging("drums", "guitar", start, end) ? "left"
      : chemistry?.exchanging("chords", "bass", start, end) ? "right" : undefined;
    const phrase = phraseBars === 1 ? 4 : phraseBars;
    this.flow.commit(plan, start, phrase, active, fill, exchange);
    this.cinematic.commit(plan, start, phrase, active, fill, exchange);
  }

  sample(mode: CameraMode, now: number, audible: (part: Part) => boolean) {
    return mode === "fixed" ? fixed : this[mode].sample(now, audible);
  }
}
