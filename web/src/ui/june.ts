import type { BarPlan } from "../core/engine";
import illustration from "./art/june.svg?raw";

export class June {
  constructor(private readonly stage: HTMLElement) {
    stage.querySelector(".june-scene")!.innerHTML = illustration;
  }

  rest(): void {
    this.stage.removeAttribute("style");
  }

  play(plan: BarPlan | undefined, beat: number, beatsPerBar: number, audible: boolean): void {
    if (!plan || (!plan.layers.includes("drums") && plan.kind !== "count_in") || !audible) {
      this.rest();
      return;
    }
    // Lift before each scheduled stroke and arrive at the skin on its onset.
    let hatLift = 0;
    let snareLift = 0;
    for (const hit of plan.events) {
      if (hit.part !== "drums") continue;
      const lead = hit.start - beat;
      if (lead < 0 || lead > 0.45) continue;
      const lift = Math.sin(Math.PI * lead / 0.45);
      if ([42, 44, 46, 51].includes(hit.note)) hatLift = Math.max(hatLift, lift);
      else if (hit.note > 36) snareLift = Math.max(snareLift, lift);
    }
    const count = plan.kind === "count_in";
    const fill = plan.stingers.includes("fill") && beat >= beatsPerBar - 1.5 && beat < beatsPerBar - 1;
    const wave = Math.sin(beat * Math.PI * 2);
    this.stage.style.setProperty("--hat", (count ? 12 + 12 * wave : 22 * hatLift) + "deg");
    this.stage.style.setProperty("--snare", (count ? 42 - 14 * wave : fill ? 55 : 28 * snareLift) + "deg");
    this.stage.style.setProperty("--nod", (fill ? -8 : 3 * wave) + "deg");
  }
}
