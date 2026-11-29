// Player model debug view: what the page heard from the player and every
// number it computed from it, live. Three layers, each from the same code the
// band uses (nothing here re-derives a formula):
//   1. input: the audio input's level against its calibration, with each
//      detected onset and the velocity its loudness turned into;
//   2. per bar: the notes, the attacks they make, and energy split into its
//      busy and loud parts against the sparse / busy thresholds;
//   3. per leader turn: the window summary the bandleader reads, after
//      sensitivity, with the trend's delta against its threshold.

import type { Calibration, ListenerEvent } from "../core/audio/listener";
import { attackStarts, CHORD_SPREAD, energyDelta, energyParts, isPitched, TREND, type BarFeatures, type PlayedNote, type PlayerSummary } from "../core/features";
import type { Dynamics } from "../core/listening";
import { DEFAULT_THRESHOLDS } from "../core/rules";

/** Bars shown, oldest on the left. */
const BARS = 8;
/** Seconds of input level shown. */
const LEVEL_SECONDS = 8;
/** Level axis, dBFS. */
const DB_MIN = -72;
const DB_MAX = 0;

interface Bar {
  bar: number;
  notes: PlayedNote[];
  f: BarFeatures;
  bpb: number;
}

interface Turn {
  bar: number;
  /** Bars the window covered (inclusive). */
  from: number;
  summary: PlayerSummary;
  rawEnergy: number;
  delta: number;
  sensitivity: number;
}

interface AudioState {
  levelDb: number;
  cal: Calibration;
}

const r2 = (x: number) => x.toFixed(2);

function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

/** A canvas sized to its box in CSS pixels, drawn at device resolution. */
function fit(canvas: HTMLCanvasElement): { ctx: CanvasRenderingContext2D; w: number; h: number } {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

export class PlayerDebug {
  private bars: Bar[] = [];
  private turns: Turn[] = [];
  private dynamics: Dynamics | null = null;
  private level: { t: number; db: number }[] = [];
  private onsets: { t: number; db: number; vel: number; chord?: string }[] = [];
  private raf = 0;
  private visible = false;
  private hoverCol: number | null = null;
  /** Sensitivity in effect now (shown before the first leader turn). */
  sensitivity = 1;

  private readonly root: HTMLElement;
  private readonly levelCanvas: HTMLCanvasElement;
  private readonly barsCanvas: HTMLCanvasElement;
  private readonly tip: HTMLElement;
  private readonly barTable: HTMLElement;
  private readonly leaderTable: HTMLElement;
  private readonly levelNote: HTMLElement;

  constructor(private audio: () => AudioState | null) {
    this.root = document.getElementById("player-debug")!;
    this.levelCanvas = document.getElementById("pd-level") as HTMLCanvasElement;
    this.barsCanvas = document.getElementById("pd-bars") as HTMLCanvasElement;
    this.tip = document.getElementById("pd-tip")!;
    this.barTable = document.getElementById("pd-bar")!;
    this.leaderTable = document.getElementById("pd-leader")!;
    this.levelNote = document.getElementById("pd-level-note")!;
    this.barsCanvas.addEventListener("mousemove", (e) => this.hover(e));
    this.barsCanvas.addEventListener("mouseleave", () => {
      this.hoverCol = null;
      this.tip.hidden = true;
      this.drawBars();
    });
    window.addEventListener("resize", () => this.visible && this.drawBars());
  }

  show(on: boolean): void {
    this.visible = on;
    this.root.hidden = !on;
    cancelAnimationFrame(this.raf);
    if (!on) return;
    this.drawBars();
    this.renderTables();
    const loop = () => {
      this.sampleLevel();
      this.drawLevel();
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  reset(): void {
    this.bars = [];
    this.turns = [];
    this.dynamics = null;
    this.onsets = [];
    if (this.visible) {
      this.drawBars();
      this.renderTables();
    }
  }

  /** A bar finished, with what the player played in it. */
  bar(bar: number, f: BarFeatures, notes: PlayedNote[], bpb: number): void {
    this.bars.push({ bar, f, notes, bpb });
    if (this.bars.length > BARS) this.bars.shift();
    if (this.visible) {
      this.drawBars();
      this.renderTables();
    }
  }

  /** A leader turn: the summary it read and the bars it came from. */
  summary(bar: number, summary: PlayerSummary, window: BarFeatures[], sensitivity: number): void {
    const rawEnergy = window.length ? window.reduce((a, f) => a + f.energy, 0) / window.length : 0;
    this.turns.push({ bar, from: bar - window.length + 1, summary, rawEnergy, delta: energyDelta(window), sensitivity });
    if (this.turns.length > BARS) this.turns.shift();
    if (this.visible) {
      this.drawBars();
      this.renderTables();
    }
  }

  heard(d: Dynamics | null): void {
    this.dynamics = d;
  }

  /** A listener event from the audio input: onsets are drawn on the level strip. */
  listener(e: ListenerEvent): void {
    if (!this.visible || e.kind !== "on") return;
    const a = this.audio();
    if (!a) return;
    const now = performance.now() / 1000;
    // A chord sends one event per string, all at one time: draw the attack once.
    const last = this.onsets[this.onsets.length - 1];
    if (last && now - last.t < 0.03 && last.vel === e.vel) return;
    // Back from velocity to the peak level that made it (the listener's own mapping, inverted).
    const { softDb, hardDb } = a.cal;
    const db = softDb + ((e.vel - 40) / 75) * Math.max(1, hardDb - softDb);
    this.onsets.push({ t: now, db, vel: e.vel, chord: e.chord });
  }

  // ---------- input level ----------

  private sampleLevel(): void {
    const a = this.audio();
    const now = performance.now() / 1000;
    if (a) this.level.push({ t: now, db: Math.max(DB_MIN, a.levelDb) });
    const cut = now - LEVEL_SECONDS;
    while (this.level.length && this.level[0].t < cut) this.level.shift();
    while (this.onsets.length && this.onsets[0].t < cut) this.onsets.shift();
  }

  private drawLevel(): void {
    const a = this.audio();
    this.levelNote.textContent = a
      ? `gate ${a.cal.gateDb} dB · soft ${a.cal.softDb} dB = vel 40 · hard ${a.cal.hardDb} dB = vel 115`
      : "Audio input is off: MIDI and computer keys have velocity already, so this strip stays empty.";
    const { ctx, w, h } = fit(this.levelCanvas);
    const ink = cssVar("--dim", "#8b93a7");
    const grid = cssVar("--line-soft", "#1e2330");
    const left = 44;
    const right = w - 8;
    const top = 8;
    const bottom = h - 18;
    const y = (db: number) => top + ((DB_MAX - Math.max(DB_MIN, Math.min(DB_MAX, db))) / (DB_MAX - DB_MIN)) * (bottom - top);
    const now = performance.now() / 1000;
    const x = (t: number) => right - ((now - t) / LEVEL_SECONDS) * (right - left);
    ctx.font = "11px system-ui, sans-serif";
    ctx.textBaseline = "middle";
    // Axis.
    ctx.strokeStyle = grid;
    ctx.lineWidth = 1;
    ctx.fillStyle = ink;
    ctx.textAlign = "right";
    for (const db of [0, -24, -48, -72]) {
      ctx.beginPath();
      ctx.moveTo(left, y(db) + 0.5);
      ctx.lineTo(right, y(db) + 0.5);
      ctx.stroke();
      ctx.fillText(`${db} dB`, left - 6, y(db));
    }
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    for (let s = 0; s <= LEVEL_SECONDS; s += 2) ctx.fillText(s === 0 ? "now" : `−${s}s`, right - (s / LEVEL_SECONDS) * (right - left), h - 4);
    if (!a) return;
    // Calibration lines: below the gate nothing counts; soft and hard set velocity 40 and 115.
    const lines: [number, string][] = [
      [a.cal.gateDb, "gate"],
      [a.cal.softDb, "soft · 40"],
      [a.cal.hardDb, "hard · 115"],
    ];
    ctx.setLineDash([4, 4]);
    ctx.textAlign = "left";
    ctx.textBaseline = "bottom";
    for (const [db, label] of lines) {
      ctx.strokeStyle = ink;
      ctx.beginPath();
      ctx.moveTo(left, y(db) + 0.5);
      ctx.lineTo(right, y(db) + 0.5);
      ctx.stroke();
      ctx.fillStyle = ink;
      ctx.fillText(label, left + 4, y(db) - 2);
    }
    ctx.setLineDash([]);
    // Level trace.
    ctx.strokeStyle = cssVar("--player", "#5cc8ff");
    ctx.lineWidth = 2;
    ctx.lineJoin = "round";
    ctx.beginPath();
    this.level.forEach((p, i) => (i ? ctx.lineTo(x(p.t), y(p.db)) : ctx.moveTo(x(p.t), y(p.db))));
    ctx.stroke();
    // Onsets: where each attack peaked and the velocity it became.
    const loud = cssVar("--pd-loud", "#d4862a");
    const surface = cssVar("--surface", "#141720");
    ctx.textAlign = "center";
    ctx.textBaseline = "bottom";
    this.onsets.forEach((o, i) => {
      const ox = x(o.t);
      const oy = y(o.db);
      ctx.beginPath();
      ctx.arc(ox, oy, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = loud;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = surface;
      ctx.stroke();
      // Label only the latest few so they don't pile up.
      if (i >= this.onsets.length - 6) {
        ctx.fillStyle = cssVar("--text", "#eef0f5");
        ctx.fillText(`${o.vel}${o.chord ? ` ${o.chord}` : ""}`, ox, oy - 7);
      }
    });
  }

  // ---------- per bar ----------

  private layout(w: number, h: number) {
    const left = 44;
    const right = w - 8;
    const col = (right - left) / BARS;
    const rollTop = 22;
    const rollBottom = Math.round(h * 0.42);
    const eTop = rollBottom + 26;
    const eBottom = h - 20;
    return { left, right, col, rollTop, rollBottom, eTop, eBottom };
  }

  /** Column of each shown bar: the latest bar is the rightmost column. */
  private colOf(i: number): number {
    return BARS - this.bars.length + i;
  }

  private drawBars(): void {
    const { ctx, w, h } = fit(this.barsCanvas);
    const L = this.layout(w, h);
    const ink = cssVar("--dim", "#8b93a7");
    const text = cssVar("--text", "#eef0f5");
    const grid = cssVar("--line-soft", "#1e2330");
    const surface = cssVar("--surface", "#141720");
    const busyC = cssVar("--pd-busy", "#36a0dc");
    const loudC = cssVar("--pd-loud", "#d4862a");
    ctx.font = "11px system-ui, sans-serif";

    // Section labels.
    ctx.fillStyle = ink;
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.fillText("notes (dot size = velocity, tick = attack)", L.left, L.rollTop - 8);
    ctx.fillText("energy per bar", L.left, L.eTop - 8);

    // Hovered column.
    if (this.hoverCol !== null) {
      ctx.fillStyle = cssVar("--surface-raised", "#1b1f2a");
      ctx.fillRect(L.left + this.hoverCol * L.col, L.rollTop - 4, L.col, L.eBottom - L.rollTop + 8);
    }

    // Bar dividers and numbers.
    ctx.strokeStyle = grid;
    ctx.lineWidth = 1;
    for (let c = 0; c <= BARS; c++) {
      const x = Math.round(L.left + c * L.col) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, L.rollTop);
      ctx.lineTo(x, L.rollBottom);
      ctx.moveTo(x, L.eTop);
      ctx.lineTo(x, L.eBottom);
      ctx.stroke();
    }
    ctx.textAlign = "center";
    ctx.fillStyle = ink;
    this.bars.forEach((b, i) => ctx.fillText(`bar ${b.bar}`, L.left + (this.colOf(i) + 0.5) * L.col, h - 6));

    // Piano roll: pitch range from what's shown, unpitched hits on a row of their own at the bottom.
    const pitches = this.bars.flatMap((b) => b.notes.filter(isPitched).map((n) => n.note));
    const lo = pitches.length ? Math.min(...pitches) - 2 : 48;
    const hi = pitches.length ? Math.max(...pitches) + 2 : 72;
    const xRow = L.rollBottom - 6;
    const py = (note: number) => (note < 0 ? xRow : L.rollTop + 6 + ((hi - note) / Math.max(1, hi - lo)) * (xRow - 14 - L.rollTop));
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.fillStyle = ink;
    ctx.fillText(midiName(hi), L.left - 6, py(hi));
    ctx.fillText(midiName(lo), L.left - 6, py(lo));
    ctx.fillText("hit", L.left - 6, xRow);
    this.bars.forEach((b, i) => {
      const x0 = L.left + this.colOf(i) * L.col;
      const bx = (beat: number) => x0 + 3 + (Math.max(0, Math.min(b.bpb, beat)) / b.bpb) * (L.col - 6);
      // Beat grid.
      ctx.strokeStyle = grid;
      ctx.setLineDash([2, 3]);
      for (let k = 1; k < b.bpb; k++) {
        ctx.beginPath();
        ctx.moveTo(Math.round(bx(k)) + 0.5, L.rollTop);
        ctx.lineTo(Math.round(bx(k)) + 0.5, L.rollBottom);
        ctx.stroke();
      }
      ctx.setLineDash([]);
      const onsets = b.notes.filter((n) => n.start >= 0 && n.start < b.bpb);
      // Attack ticks above the roll, one per attack (same grouping as the features).
      ctx.strokeStyle = text;
      ctx.lineWidth = 2;
      for (const t of attackStarts(onsets.map((n) => n.start))) {
        ctx.beginPath();
        ctx.moveTo(bx(t), L.rollTop - 2);
        ctx.lineTo(bx(t), L.rollTop + 4);
        ctx.stroke();
      }
      ctx.lineWidth = 1;
      for (const n of onsets) {
        const r = 2 + (n.vel / 127) * 4;
        ctx.beginPath();
        if (n.note < 0) {
          const cx = bx(n.start);
          ctx.moveTo(cx - r, xRow - r);
          ctx.lineTo(cx + r, xRow + r);
          ctx.moveTo(cx + r, xRow - r);
          ctx.lineTo(cx - r, xRow + r);
          ctx.strokeStyle = text;
          ctx.lineWidth = 2;
          ctx.stroke();
          ctx.lineWidth = 1;
        } else {
          ctx.arc(bx(n.start), py(n.note), r, 0, Math.PI * 2);
          ctx.fillStyle = cssVar("--player", "#5cc8ff");
          ctx.fill();
          ctx.strokeStyle = surface;
          ctx.lineWidth = 1.5;
          ctx.stroke();
          ctx.lineWidth = 1;
        }
      }
    });

    // Energy: one axis, 0–1.
    const ey = (v: number) => L.eBottom - Math.max(0, Math.min(1, v)) * (L.eBottom - L.eTop);
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.fillStyle = ink;
    for (const v of [0, 0.5, 1]) {
      ctx.strokeStyle = grid;
      ctx.beginPath();
      ctx.moveTo(L.left, Math.round(ey(v)) + 0.5);
      ctx.lineTo(L.right, Math.round(ey(v)) + 0.5);
      ctx.stroke();
      ctx.fillText(v.toFixed(1), L.left - 6, ey(v));
    }
    // Stacked parts: busy at the base, loud on top, a 2px surface gap between.
    const barW = Math.min(36, L.col * 0.42);
    this.bars.forEach((b, i) => {
      const cx = L.left + (this.colOf(i) + 0.5) * L.col;
      const p = energyParts(b.f.density, b.f.meanVelocity, b.f.noteCount);
      const busyTop = ey(p.busy);
      if (p.busy > 0) roundedTop(ctx, cx - barW / 2, busyTop, barW, ey(0) - busyTop, p.loud > 0 ? 0 : 4, busyC);
      if (p.loud > 0) {
        const top = ey(Math.min(1, p.busy + p.loud));
        const bottom = p.busy > 0 ? busyTop - 2 : ey(0);
        if (bottom > top) roundedTop(ctx, cx - barW / 2, top, barW, bottom - top, 4, loudC);
      }
      ctx.fillStyle = text;
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      ctx.fillText(r2(b.f.energy), cx, ey(b.f.energy) - 3);
    });
    // Thresholds where the rule leader's mood changes (entering; it leaves a little past them).
    const T = DEFAULT_THRESHOLDS;
    ctx.setLineDash([5, 4]);
    ctx.textAlign = "right";
    ctx.textBaseline = "bottom";
    for (const [v, label] of [
      [T.busyEnter, `busy ≥ ${T.busyEnter}`],
      [T.sparseEnter, `sparse < ${T.sparseEnter}`],
    ] as [number, string][]) {
      ctx.strokeStyle = ink;
      ctx.beginPath();
      ctx.moveTo(L.left, Math.round(ey(v)) + 0.5);
      ctx.lineTo(L.right, Math.round(ey(v)) + 0.5);
      ctx.stroke();
      ctx.fillStyle = ink;
      ctx.fillText(label, L.right - 2, ey(v) - 2);
    }
    ctx.setLineDash([]);
    // Leader turns: the window's energy after sensitivity, drawn across the bars it covered.
    const first = this.bars[0]?.bar ?? 0;
    for (const t of this.turns) {
      const c0 = this.colOf(0) + (t.from - first);
      const c1 = this.colOf(0) + (t.bar - first);
      if (c1 < 0 || c0 >= BARS) continue;
      const x0 = L.left + Math.max(0, c0) * L.col + 4;
      const x1 = L.left + Math.min(BARS - 1, c1) * L.col + L.col - 4;
      const yy = ey(t.summary.energy);
      ctx.strokeStyle = text;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(x0, yy);
      ctx.lineTo(x1, yy);
      ctx.stroke();
      ctx.lineWidth = 1;
      ctx.fillStyle = text;
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      const arrow = t.summary.trend === "rising" ? "↑" : t.summary.trend === "falling" ? "↓" : "→";
      ctx.fillText(`leader ${r2(t.summary.energy)} ${arrow}`, x0, yy + 3);
    }
  }

  private hover(e: MouseEvent): void {
    const rect = this.barsCanvas.getBoundingClientRect();
    const L = this.layout(rect.width, rect.height);
    const c = Math.floor((e.clientX - rect.left - L.left) / L.col);
    const i = c - this.colOf(0);
    if (c < 0 || c >= BARS || i < 0 || i >= this.bars.length) {
      this.hoverCol = null;
      this.tip.hidden = true;
      this.drawBars();
      return;
    }
    if (c !== this.hoverCol) {
      this.hoverCol = c;
      this.drawBars();
    }
    const b = this.bars[i];
    const p = energyParts(b.f.density, b.f.meanVelocity, b.f.noteCount);
    this.tip.innerHTML = "";
    const head = document.createElement("div");
    head.className = "pd-tip-head";
    head.textContent = `bar ${b.bar} · energy ${r2(b.f.energy)}`;
    this.tip.append(head);
    for (const [label, value, swatch] of [
      ["busy part", `${r2(p.busy)} (${b.f.attacks} attacks, ${r2(b.f.density)}/beat)`, "busy"],
      ["loud part", `${r2(p.loud)} (mean vel ${Math.round(b.f.meanVelocity * 127)})`, "loud"],
      ["notes", String(b.f.noteCount), ""],
    ]) {
      const row = document.createElement("div");
      row.className = "pd-tip-row";
      const k = document.createElement("span");
      if (swatch) {
        const sw = document.createElement("i");
        sw.className = `pd-swatch ${swatch}`;
        k.append(sw);
      }
      k.append(label);
      const v = document.createElement("span");
      v.textContent = value;
      row.append(k, v);
      this.tip.append(row);
    }
    this.tip.hidden = false;
    const tx = Math.min(rect.width - 230, Math.max(0, e.clientX - rect.left + 14));
    this.tip.style.left = `${tx}px`;
    this.tip.style.top = `${e.clientY - rect.top + 14}px`;
  }

  // ---------- readouts ----------

  private renderTables(): void {
    const b = this.bars[this.bars.length - 1];
    if (!b) {
      table(this.barTable, [["", "Play a bar to see its numbers."]]);
    } else {
      const p = energyParts(b.f.density, b.f.meanVelocity, b.f.noteCount);
      table(this.barTable, [
        ["bar", String(b.bar)],
        ["notes", String(b.f.noteCount)],
        ["attacks", `${b.f.attacks} (onsets within ${CHORD_SPREAD} beat join)`],
        ["density", `${r2(b.f.density)} attacks/beat`],
        ["busy part", `${r2(p.busy)} = 0.55 × min(1, density ÷ 2.4)`],
        ["mean velocity", `${Math.round(b.f.meanVelocity * 127)} / 127`],
        ["loud part", `${r2(p.loud)} = 0.45 × velocity`],
        ["energy", `${r2(b.f.energy)}`],
        ["rests", `${Math.round(b.f.restRatio * 100)}% of 16ths silent`],
        ["repetition", r2(b.f.repetition)],
        ["register", b.f.register === null ? "–" : midiName(Math.round(b.f.register))],
      ]);
    }
    const t = this.turns[this.turns.length - 1];
    const d = this.dynamics;
    if (!t) {
      table(this.leaderTable, [["sensitivity", `×${this.sensitivity}`], ["", "The bandleader reads a summary every few bars; the first one shows here."]]);
      return;
    }
    const thr = TREND / t.sensitivity;
    const T = DEFAULT_THRESHOLDS;
    const e = t.summary.energy;
    const zone = t.summary.silent_bars >= Math.min(t.summary.bars, Math.max(2, t.summary.bars - 1)) ? "silent" : e >= T.busyEnter ? "busy" : e < T.sparseEnter ? "sparse" : e >= T.busyExit && e < T.busyEnter ? "groove (busy if it was busy)" : e >= T.sparseEnter && e < T.sparseExit ? "groove (sparse if it was sparse)" : "groove";
    table(this.leaderTable, [
      ["turn at bar", `${t.bar} (bars ${t.from}–${t.bar})`],
      ["energy", `${r2(t.rawEnergy)} × ${t.sensitivity} sensitivity = ${r2(e)}`],
      ["rules mood", zone],
      ["trend", `${t.summary.trend}: Δ ${t.delta >= 0 ? "+" : ""}${r2(t.delta)} vs ±${r2(thr)}`],
      ["dynamics", d?.shape ? `${d.shape}${d.change !== null ? `, velocity ${d.change >= 0 ? "+" : ""}${r2(d.change)} over the phrase` : ""}` : "–"],
      ["density", `${r2(t.summary.density)} attacks/beat`],
      ["mean velocity", r2(t.summary.mean_velocity)],
      ["rests", r2(t.summary.rest_ratio)],
      ["repetition", r2(t.summary.repetition)],
      ["register", t.summary.register ?? "–"],
      ["silent bars", String(t.summary.silent_bars)],
    ]);
  }
}

function roundedTop(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number, fill: string): void {
  const rr = Math.min(r, h, w / 2);
  ctx.beginPath();
  ctx.moveTo(x, y + h);
  ctx.lineTo(x, y + rr);
  ctx.arcTo(x, y, x + rr, y, rr);
  ctx.lineTo(x + w - rr, y);
  ctx.arcTo(x + w, y, x + w, y + rr, rr);
  ctx.lineTo(x + w, y + h);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
}

function table(el: HTMLElement, rows: [string, string][]): void {
  el.replaceChildren(
    ...rows.map(([k, v]) => {
      const dt = document.createElement("dt");
      dt.textContent = k;
      const dd = document.createElement("dd");
      dd.textContent = v;
      return [dt, dd];
    }).flat(),
  );
}

const NAMES = ["C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "A♯", "B"];
function midiName(n: number): string {
  return `${NAMES[((n % 12) + 12) % 12]}${Math.floor(n / 12) - 1}`;
}
