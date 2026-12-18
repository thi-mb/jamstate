import type { BarPlan } from "../core/engine";
import type { Part } from "../core/types";
import type { BandStage } from "./band-stage";
import { CameraScore, fixed, type CameraMode } from "./stage-camera";
import { BandChemistry } from "./band-chemistry";
import { DomScore } from "./dom-score";
import { JuneScore } from "./june-score";
import { ToshiScore } from "./toshi-score";
import { MikoScore } from "./miko-score";

export class RhythmSection {
  cameraMode: CameraMode = "flow";
  private camera = new CameraScore();
  private chemistry = new BandChemistry();
  private bass = new DomScore();
  private guitar = new ToshiScore();
  private keys = new MikoScore();
  private score = new JuneScore();
  private view?: BandStage;
  private reduced = matchMedia("(prefers-reduced-motion: reduce)");
  private visible = true;

  constructor(stage: HTMLElement) {
    const room = stage.querySelector<HTMLElement>(".band-scene")!;
    // Loading or losing WebGL must never block playback.
    import("./band-stage")
      .then(async ({ BandStage }) => {
        const view = await BandStage.create(room);
        this.view = view;
        this.reduced.addEventListener("change", () => view.rest());
        new IntersectionObserver(([entry]) => {
          this.visible = entry.isIntersecting;
        }).observe(room);
      })
      .catch((error) => console.warn("The band will use the still portrait", error));
  }

  note(beat: number, pitch: number, vel: number): void {
    this.score.expression.note(beat, pitch, vel);
  }

  commit(plan: BarPlan, startBeat: number, beats: number, timeAt: (start: number) => number, phraseBars: number): void {
    this.chemistry.commit(plan, timeAt, beats);
    this.camera.commit(plan, timeAt(0), beats, phraseBars, this.chemistry);
    this.bass.commit(plan.events, timeAt, 60 / plan.bpm);
    this.guitar.commit(plan.events, timeAt, 60 / plan.bpm);
    this.keys.commit(plan.events, timeAt, 60 / plan.bpm);
    this.score.commit(plan.events, timeAt);
    this.score.expression.commit(plan, startBeat, beats);
  }

  rest(): void {
    this.camera = new CameraScore();
    this.chemistry = new BandChemistry();
    this.bass = new DomScore();
    this.score = new JuneScore();
    this.guitar = new ToshiScore();
    this.keys = new MikoScore();
    this.view?.rest();
  }

  play(plan: BarPlan | undefined, beat: number, now: number, audible: (part: Part) => boolean, instrument: string | null): void {
    if (!this.view || !this.visible || this.reduced.matches) return;
    const drums = audible("drums"), bass = audible("bass");
    this.view.play({
      camera: plan ? this.camera.sample(this.cameraMode, now, audible) : fixed,
      drums: drums ? this.score : null,
      bass: bass ? this.bass : null,
      guitar: audible("guitar") ? this.guitar : null,
      keys: audible("chords") ? this.keys : null,
      brushes: (instrument ?? plan?.band.drums?.instrument) === "brushes",
      face: this.score.expression.sample(beat),
      exchange: this.chemistry.sample(now, part => audible(part) && (!plan || plan.lineup.includes(part))),
      plan, beat, now,
    });
  }
}
