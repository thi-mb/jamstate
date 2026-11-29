// Guided calibration for the audio input (v0.7): a dialog that walks the
// player through quiet, soft, hard and timing at their own pace. Each step
// waits for Record, counts in, shows a live meter and what it heard, and can
// be redone; nothing is saved until the player has tried the result.
// The arithmetic stays in core/audio/calibrate.ts.

import { calibrateLevels, latencyFromTaps, type LevelTake } from "../core/audio/calibrate";
import { DEFAULT_CALIBRATION, type AudioListener, type Calibration } from "../core/audio/listener";

export interface CalibrationHost {
  listener(): AudioListener | null;
  /** Called with every input frame while set. */
  setTap(fn: (() => void) | null): void;
  audio(): AudioContext;
  outputLatency(): number;
  /** The browser's own idea of the input's latency (used when timing is skipped). */
  inputLatency(): number;
  clipping(): boolean;
  save(cal: Calibration, latency: number | null): void;
  /** Put back the stored calibration (cancel, or after saving). */
  restore(): void;
}

type StepId = "quiet" | "soft" | "hard" | "timing";

interface Take extends LevelTake {
  onsetTimes: number[];
  clipped: boolean;
}

const STEPS: { id: StepId; title: string; what: string; seconds: number }[] = [
  { id: "quiet", title: "Quiet", what: "Leave the guitar connected and don't play: mute the strings with your hand. This measures the noise floor, so hum and hiss are ignored.", seconds: 3 },
  { id: "soft", title: "Soft", what: "Play the way you play your quietest: light single notes and gentle strums, a few seconds of it. This sets velocity 40.", seconds: 6 },
  { id: "hard", title: "Hard", what: "Now dig in: the loudest you'd play in a jam, strums and notes. This sets velocity 115.", seconds: 6 },
  { id: "timing", title: "Timing", what: "You'll hear 4 count-in clicks, then 8 more: play one short note on each of the 8. This measures the input delay so the band lines up with you.", seconds: 0 },
];

const COUNT_IN = 4;
const TAPS = 8;
const CLICK_GAP = 0.6;
/** Fewer onsets than this in a soft or hard take is too little to go on. */
const MIN_NOTES = 3;

const DB_MIN = -72;
const pct = (db: number) => `${Math.max(0, Math.min(100, ((db - DB_MIN) / -DB_MIN) * 100))}%`;
const median = (xs: number[]) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class CalibrationWizard {
  private dialog: HTMLDialogElement;
  private body: HTMLElement;
  private actions: HTMLElement;
  private stepper: HTMLElement;
  private meterFill: HTMLElement;
  private meterMarks: HTMLElement;
  private meterClip: HTMLElement;
  private raf = 0;
  private takes: Partial<Record<StepId, Take>> = {};
  private latency: number | null = null;
  private result: Calibration | null = null;
  /** Bumped on close so a running step stops. */
  private run = 0;
  private busy = false;

  constructor(private host: CalibrationHost) {
    this.dialog = document.getElementById("cal-dialog") as HTMLDialogElement;
    this.body = document.getElementById("cal-body")!;
    this.actions = document.getElementById("cal-actions")!;
    this.stepper = document.getElementById("cal-steps")!;
    this.meterFill = document.getElementById("cal-meter-fill")!;
    this.meterMarks = document.getElementById("cal-meter-marks")!;
    this.meterClip = document.getElementById("cal-meter-clip")!;
    document.getElementById("cal-close")!.onclick = () => this.close();
    // Esc closes too: put the old calibration back.
    this.dialog.addEventListener("cancel", (e) => {
      e.preventDefault();
      this.close();
    });
  }

  open(): void {
    const L = this.host.listener();
    if (!L) return;
    this.takes = {};
    this.latency = null;
    this.result = null;
    // Hear everything while calibrating.
    L.cal = { ...L.cal, gateDb: -90 };
    if (!this.dialog.open) this.dialog.showModal();
    this.meter(true);
    this.intro();
  }

  private close(): void {
    this.run++;
    this.busy = false;
    this.host.setTap(null);
    this.meter(false);
    this.host.restore();
    if (this.dialog.open) this.dialog.close();
  }

  // ---------- screens ----------

  private intro(): void {
    this.showSteps(null);
    this.marks([]);
    this.render(
      `<h3>Calibrate your input</h3>
       <p>Four short steps teach jamstate how your guitar sounds through this input, so soft playing reads as soft and hard as hard. It takes about a minute, and you go at your own pace: each step waits for you.</p>
       <ol class="cal-overview">${STEPS.map((s) => `<li><b>${s.title}.</b> ${s.what}</li>`).join("")}</ol>
       <p class="dim">Before you start: set the interface's gain so your hardest playing lights the meter below near the top without showing <b>clip</b>. Pick the right input channel (instrument is 2 on a Scarlett Solo). Stop the band first, so the input only hears you.</p>`,
    );
    this.buttons([["Start", "primary", () => this.step(0)], ["Cancel", "", () => this.close()]]);
  }

  private step(i: number): void {
    const s = STEPS[i];
    this.showSteps(i);
    if (s.id === "timing") return this.timingReady(i);
    this.render(
      `<div class="cal-kicker">Step ${i + 1} of ${STEPS.length}</div>
       <h3>${s.title}</h3>
       <p>${s.what}</p>
       <p class="dim">Press Record when you're ready. You'll get a 3-second count-in, then it listens for ${s.seconds} seconds.</p>`,
    );
    this.buttons([
      ["Record", "primary", () => void this.record(i)],
      ...(i > 0 ? ([["Back", "", () => this.step(i - 1)]] as Btn[]) : []),
    ]);
  }

  private async record(i: number): Promise<void> {
    const s = STEPS[i];
    const run = ++this.run;
    this.busy = true;
    this.buttons([["Stop", "", () => { this.run++; this.busy = false; this.step(i); }]]);
    for (let n = 3; n > 0; n--) {
      this.render(`<div class="cal-kicker">Step ${i + 1} of ${STEPS.length} · ${s.title}</div><div class="cal-count">${n}</div><p class="cal-cue">${cue(s.id)} in…</p>`);
      await sleep(1000);
      if (run !== this.run) return;
    }
    this.render(
      `<div class="cal-kicker">Step ${i + 1} of ${STEPS.length} · ${s.title}</div>
       <p class="cal-cue live">${cue(s.id)} now</p>
       <div class="cal-progress"><div id="cal-progress-fill"></div></div>
       <p class="dim small" id="cal-heard">Listening…</p>`,
    );
    const take = await this.listen(s.seconds, run, (heard, elapsed) => {
      const fill = document.getElementById("cal-progress-fill");
      if (fill) fill.style.width = `${Math.min(100, (elapsed / s.seconds) * 100)}%`;
      const h = document.getElementById("cal-heard");
      if (h) h.textContent = s.id === "quiet" ? "Listening to the noise floor…" : `Heard ${heard} note${heard === 1 ? "" : "s"} so far`;
    });
    if (!take) return;
    this.busy = false;
    this.takes[s.id] = take;
    this.review(i, take);
  }

  /** After a level step: what it heard, anything worth fixing, and Next / Redo. */
  private review(i: number, take: Take): void {
    const s = STEPS[i];
    const notes: string[] = [];
    let ok = true;
    let line: string;
    if (s.id === "quiet") {
      const noise = quantile95(take.levels);
      line = `Noise floor about <b>${Math.round(noise)} dB</b>.`;
      if (noise > -40) {
        ok = false;
        notes.push("That's a noisy input: hum, a single-coil buzz or the gain set high. Anything quieter than the gate will be ignored, so soft notes may get lost. Try muting the strings, or a little less gain, and redo.");
      }
      if (take.onsetTimes.length > 2) notes.push(`It heard ${take.onsetTimes.length} sounds while you were quiet: if that wasn't you, redo with the strings muted.`);
      this.marks([[noise, "noise"]]);
    } else {
      const n = take.peaks.length;
      const med = median(take.peaks);
      line = n ? `Heard <b>${n} note${n === 1 ? "" : "s"}</b>, typical peak <b>${Math.round(med)} dB</b>.` : "Didn't hear any notes.";
      if (n < MIN_NOTES) {
        ok = false;
        notes.push(`That's too few to go on (${MIN_NOTES} or more). Check the channel and that the meter moves when you play, then redo.`);
      }
      if (s.id === "hard" && take.clipped) {
        ok = false;
        notes.push("The input clipped: turn the interface's gain down a little, then redo this step and the soft one.");
      }
      const soft = this.takes.soft;
      if (s.id === "hard" && soft?.peaks.length && n && med - median(soft.peaks) < 6) {
        notes.push(`Soft and hard came out only ${Math.max(0, Math.round(med - median(soft.peaks)))} dB apart. jamstate will spread them to 6 dB, but your range will feel squashed: play the hard take harder, or the soft one softer.`);
      }
      this.marks(this.levelMarks());
    }
    this.render(
      `<div class="cal-kicker">Step ${i + 1} of ${STEPS.length} · ${s.title}</div>
       <h3>${ok ? "Got it" : "Worth another go"}</h3>
       <p>${line}</p>
       ${notes.map((t) => `<p class="cal-note${ok ? "" : " warn"}">${t}</p>`).join("")}`,
    );
    this.buttons([
      [ok ? "Next" : "Use it anyway", ok ? "primary" : "", () => this.step(i + 1)],
      ["Redo", ok ? "" : "primary", () => this.step(i)],
    ]);
  }

  private timingReady(i: number): void {
    this.render(
      `<div class="cal-kicker">Step ${i + 1} of ${STEPS.length}</div>
       <h3>Timing</h3>
       <p>${STEPS[i].what}</p>
       <div class="cal-clicks">${dots()}</div>
       <p class="dim">Optional: skip it and jamstate uses the delay the browser reports.</p>`,
    );
    this.buttons([
      ["Start clicks", "primary", () => void this.timing(i)],
      ["Skip", "", () => this.finish()],
      ["Back", "", () => this.step(i - 1)],
    ]);
  }

  private async timing(i: number): Promise<void> {
    const run = ++this.run;
    this.busy = true;
    this.buttons([["Stop", "", () => { this.run++; this.busy = false; this.timingReady(i); }]]);
    this.render(
      `<div class="cal-kicker">Step ${i + 1} of ${STEPS.length} · Timing</div>
       <p class="cal-cue" id="cal-tcue">Listen: 4 count-in clicks</p>
       <div class="cal-clicks">${dots()}</div>
       <p class="dim small" id="cal-heard"></p>`,
    );
    const ctx = this.host.audio();
    const start = ctx.currentTime + 0.5;
    const all = Array.from({ length: COUNT_IN + TAPS }, (_, k) => start + k * CLICK_GAP);
    all.forEach((t, k) => click(ctx, t, k < COUNT_IN));
    const clicks = all.slice(COUNT_IN);
    const seconds = 0.5 + all.length * CLICK_GAP + 0.4;
    const take = await this.listen(seconds, run, () => {
      const now = ctx.currentTime;
      let k = -1;
      all.forEach((t, j) => t <= now && (k = j));
      document.querySelectorAll<HTMLElement>("#cal-body .cal-dot").forEach((d, j) => d.classList.toggle("on", j === k));
      const cueEl = document.getElementById("cal-tcue");
      if (cueEl && k >= COUNT_IN - 1) cueEl.textContent = k >= COUNT_IN ? `Play on each click: ${Math.min(TAPS, k - COUNT_IN + 1)} of ${TAPS}` : "Play from the next click";
    });
    if (!take) return;
    this.busy = false;
    this.latency = latencyFromTaps(clicks, take.onsetTimes, this.host.outputLatency());
    const answered = clicks.filter((c) => take.onsetTimes.some((o) => Math.abs(o - c - 0.05) <= 0.2)).length;
    if (this.latency === null) {
      this.render(
        `<div class="cal-kicker">Step ${i + 1} of ${STEPS.length} · Timing</div>
         <h3>Worth another go</h3>
         <p>It matched ${answered} of ${TAPS} clicks; it needs at least 4. Play one short, clear note right on each click after the count-in.</p>`,
      );
      this.buttons([["Redo", "primary", () => this.timingReady(i)], ["Skip timing", "", () => this.finish()]]);
      return;
    }
    this.render(
      `<div class="cal-kicker">Step ${i + 1} of ${STEPS.length} · Timing</div>
       <h3>Got it</h3>
       <p>Matched ${answered} of ${TAPS} clicks: your input arrives about <b>${Math.round(this.latency * 1000)} ms</b> late, and the band will allow for it.</p>`,
    );
    this.buttons([["Next", "primary", () => this.finish()], ["Redo", "", () => this.timingReady(i)]]);
  }

  /** The result, tried live before it's saved. */
  private finish(): void {
    const L = this.host.listener();
    const { quiet, soft, hard } = this.takes;
    if (!L || !quiet || !soft || !hard) return this.intro();
    const cal = calibrateLevels(quiet.levels, soft, hard, { ...DEFAULT_CALIBRATION, latency: this.latency ?? this.host.inputLatency() });
    this.result = cal;
    L.cal = cal;
    this.showSteps(STEPS.length);
    this.marks(this.levelMarks(cal));
    this.render(
      `<h3>Try it</h3>
       <p>Play a few notes, soft to hard: each shows the velocity it becomes (1–127). Soft playing should land around 40, your hardest around 115.</p>
       <div class="cal-try">
         <div class="cal-vel" id="cal-vel">–</div>
         <div class="cal-velbar"><div id="cal-velbar-fill"></div><span style="left:${(40 / 127) * 100}%">40</span><span style="left:${(115 / 127) * 100}%">115</span></div>
       </div>
       <dl class="cal-summary">
         <dt>noise gate</dt><dd>${cal.gateDb} dB</dd>
         <dt>soft (velocity 40)</dt><dd>${cal.softDb} dB</dd>
         <dt>hard (velocity 115)</dt><dd>${cal.hardDb} dB</dd>
         <dt>input delay</dt><dd>${Math.round(cal.latency * 1000)} ms${this.latency === null ? " (from the browser)" : " (tapped)"}</dd>
       </dl>`,
    );
    this.buttons([
      ["Save", "primary", () => {
        this.host.save(cal, this.latency);
        this.close();
      }],
      ["Start over", "", () => this.open()],
      ["Cancel", "", () => this.close()],
    ]);
    // Show each new note's velocity while this screen is up.
    const seen = L.onsets.length;
    let shown = seen;
    const watch = () => {
      if (!this.dialog.open || this.result !== cal || this.busy) return;
      if (L.onsets.length > shown) {
        const o = L.onsets[L.onsets.length - 1];
        shown = L.onsets.length;
        const v = L.velocityOf(o.peakDb);
        const el = document.getElementById("cal-vel");
        const fill = document.getElementById("cal-velbar-fill");
        if (el) el.textContent = String(v);
        if (fill) fill.style.width = `${(v / 127) * 100}%`;
      }
      requestAnimationFrame(watch);
    };
    requestAnimationFrame(watch);
  }

  // ---------- listening ----------

  private async listen(seconds: number, run: number, tick: (heard: number, elapsed: number) => void): Promise<Take | null> {
    const L = this.host.listener();
    if (!L) return null;
    const take: Take = { levels: [], peaks: [], onsetTimes: [], clipped: false };
    const before = L.onsets.length;
    this.host.setTap(() => {
      take.levels.push(L.levelDb);
      if (this.host.clipping()) take.clipped = true;
    });
    const t0 = performance.now();
    while ((performance.now() - t0) / 1000 < seconds) {
      if (run !== this.run) {
        this.host.setTap(null);
        return null;
      }
      tick(L.onsets.length - before, (performance.now() - t0) / 1000);
      await sleep(50);
    }
    this.host.setTap(null);
    for (const o of L.onsets.slice(before)) {
      take.peaks.push(o.peakDb);
      take.onsetTimes.push(o.time);
    }
    return take;
  }

  // ---------- pieces ----------

  private levelMarks(cal?: Calibration): [number, string][] {
    const marks: [number, string][] = [];
    if (cal) marks.push([cal.gateDb, "gate"]);
    const soft = cal?.softDb ?? (this.takes.soft?.peaks.length ? median(this.takes.soft.peaks) : NaN);
    const hard = cal?.hardDb ?? (this.takes.hard?.peaks.length ? median(this.takes.hard.peaks) : NaN);
    if (Number.isFinite(soft)) marks.push([soft, "soft"]);
    if (Number.isFinite(hard)) marks.push([hard, "hard"]);
    return marks;
  }

  private marks(list: [number, string][]): void {
    this.meterMarks.replaceChildren(
      ...list.map(([db, label]) => {
        const m = document.createElement("span");
        m.className = "cal-mark";
        m.style.left = pct(db);
        m.dataset.label = label;
        m.title = `${label}: ${Math.round(db)} dB`;
        return m;
      }),
    );
  }

  private meter(on: boolean): void {
    cancelAnimationFrame(this.raf);
    if (!on) return;
    const draw = () => {
      const L = this.host.listener();
      if (L) this.meterFill.style.width = pct(L.levelDb);
      this.meterClip.hidden = !this.host.clipping();
      this.raf = requestAnimationFrame(draw);
    };
    this.raf = requestAnimationFrame(draw);
  }

  private showSteps(current: number | null): void {
    this.stepper.replaceChildren(
      ...[...STEPS.map((s) => s.title), "Try it"].map((t, k) => {
        const li = document.createElement("li");
        li.textContent = t;
        if (current !== null && k < current) li.className = "done";
        if (current === k) li.className = "now";
        if (current === k) li.setAttribute("aria-current", "step");
        return li;
      }),
    );
  }

  private render(html: string): void {
    this.body.innerHTML = html;
  }

  private buttons(list: Btn[]): void {
    this.actions.replaceChildren(
      ...list.map(([label, cls, fn]) => {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = label;
        if (cls) b.className = cls;
        b.onclick = fn;
        return b;
      }),
    );
    (this.actions.querySelector("button.primary") as HTMLButtonElement | null)?.focus();
  }
}

type Btn = [string, string, () => void];

function cue(id: StepId): string {
  return id === "quiet" ? "Stay quiet" : id === "soft" ? "Play softly" : id === "hard" ? "Play hard" : "Play on the clicks";
}

function dots(): string {
  return Array.from({ length: COUNT_IN + TAPS }, (_, k) => `<span class="cal-dot${k < COUNT_IN ? " count" : ""}"></span>`).join("");
}

function quantile95(xs: number[]): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(0.95 * (s.length - 1))];
}

function click(ctx: AudioContext, t: number, countIn: boolean): void {
  const o = ctx.createOscillator();
  const g = ctx.createGain();
  o.frequency.value = countIn ? 1000 : 1500;
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(0.4, t + 0.002);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.05);
  o.connect(g).connect(ctx.destination);
  o.start(t);
  o.stop(t + 0.06);
}
