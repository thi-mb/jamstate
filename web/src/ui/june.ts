import type { BarPlan } from "../core/engine";
import { JuneScore } from "./june-score";
import type { JuneStage } from "./june-stage";

export class June {
  private score = new JuneScore();
  private view?: JuneStage;
  private reduced = matchMedia("(prefers-reduced-motion: reduce)");
  private visible = true;

  constructor(stage: HTMLElement) {
    const room = stage.querySelector<HTMLElement>(".june-scene")!;
    // Loading or losing WebGL must never block playback.
    import("./june-stage")
      .then(async ({ JuneStage }) => {
        const view = await JuneStage.create(room);
        this.view = view;
        this.reduced.addEventListener("change", () => view.rest());
        new IntersectionObserver(([entry]) => {
          this.visible = entry.isIntersecting;
        }).observe(room);
      })
      .catch((error) => console.warn("June will use the still portrait", error));
  }

  note(beat: number, pitch: number, vel: number): void {
    this.score.expression.note(beat, pitch, vel);
  }

  commit(plan: BarPlan, startBeat: number, beats: number, timeAt: (start: number) => number): void {
    this.score.commit(plan.events, timeAt);
    this.score.expression.commit(plan, startBeat, beats);
  }

  rest(): void {
    this.score = new JuneScore();
    this.view?.rest();
  }

  play(plan: BarPlan | undefined, beat: number, now: number, audible: boolean, instrument: string | null): void {
    if (!this.view || !this.visible || this.reduced.matches) return;
    this.view.play(this.score, plan, beat, now, audible, (instrument ?? plan?.band.drums?.instrument) === "brushes");
  }
}
