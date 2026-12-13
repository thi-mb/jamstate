import type { BarPlan } from "../core/engine";
import type { BandStage } from "./band-stage";
import { DomScore } from "./dom-score";
import { JuneScore } from "./june-score";

export class RhythmSection {
  private bass = new DomScore();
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

  commit(plan: BarPlan, startBeat: number, beats: number, timeAt: (start: number) => number): void {
    this.bass.commit(plan.events, timeAt, 60 / plan.bpm);
    this.score.commit(plan.events, timeAt);
    this.score.expression.commit(plan, startBeat, beats);
  }

  rest(): void {
    this.bass = new DomScore();
    this.score = new JuneScore();
    this.view?.rest();
  }

  play(plan: BarPlan | undefined, beat: number, now: number, drums: boolean, bass: boolean, instrument: string | null): void {
    if (!this.view || !this.visible || this.reduced.matches) return;
    this.view.play(drums ? this.score : null, bass ? this.bass : null, plan, beat, now, (instrument ?? plan?.band.drums?.instrument) === "brushes");
  }
}
