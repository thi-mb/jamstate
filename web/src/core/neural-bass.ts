// Mid-layer PartGenerator wrapper that lets Dom play bass from the neural
// accompaniment model served behind /api/relay/bass/generate.
//
// Follows ADR-0001 / ADR-0005 / ADR-0015:
// - Never blocks the audio clock: prefetches bar N+1 asynchronously as soon as
//   bar N is generated (~2,000 ms ahead of bar N+1's commit deadline; GPU
//   generation takes ~18-25 ms).
// - Validates the prefetched bar's chord root at commit time (in case of a
//   section jump or Follow Me chord pivot); on any miss or server error,
//   transparently falls back to GrooveGenerator so the music never stutters.

import type { BarContext, PartGenerator } from "./engine";
import { GrooveGenerator } from "./groove";
import type { NoteEvent, Part } from "./types";

export type NeuralBassStyle = "AUTO" | "ROCK" | "JAZZ" | "FUNK" | "BLUES" | "METAL" | "POP" | "GENERAL";
export type NeuralBassMovement = "AUTO" | "0" | "1" | "2";

export interface NeuralBassConfig {
  enabled: boolean;
  style: NeuralBassStyle;
  movement: NeuralBassMovement;
  endpoint?: string;
  cfgScale?: number;
  tempPos?: number;
  tempPitch?: number;
}

export interface NeuralBassStatus {
  active: boolean;
  lastLatencyMs: number | null;
  lastStyle: string | null;
  lastNotes: number;
  hits: number;
  fallbacks: number;
  lastError: string | null;
}

interface BarSnapshot {
  bar: number;
  chord: string;
  events: NoteEvent[];
}

interface PrefetchedBar {
  bar: number;
  chordSymbol: string;
  chordRoot: number;
  events: NoteEvent[];
  latencyMs: number;
  style: string;
}

export class NeuralBassGenerator implements PartGenerator {
  private fallback = new GrooveGenerator();
  private history: BarSnapshot[] = [];
  private prefetched: PrefetchedBar | null = null;
  private pendingBar: number | null = null;
  private abort: AbortController | null = null;
  private stopped = false;
  private lastStyleRequested: string | null = null;

  readonly stats: NeuralBassStatus = {
    active: false,
    lastLatencyMs: null,
    lastStyle: null,
    lastNotes: 0,
    hits: 0,
    fallbacks: 0,
    lastError: null,
  };

  constructor(
    private getConfig: () => NeuralBassConfig,
    private onStatus?: (status: NeuralBassStatus) => void,
  ) {}

  /** Attach live human player notes heard during `bar` so Dom reacts to you too. */
  observePlayerNotes(bar: number, notes: { start: number; dur: number; note: number; vel: number }[]): void {
    if (!notes.length) return;
    const snap = this.history.find((h) => h.bar === bar);
    if (!snap) return;
    for (const n of notes) {
      snap.events.push({ start: n.start, dur: n.dur, note: n.note, vel: n.vel, part: "player" });
    }
  }

  /** Cancel any in-flight prefetch when playback stops. */
  stop(): void {
    this.stopped = true;
    this.abort?.abort();
    this.abort = null;
    this.pendingBar = null;
    this.prefetched = null;
  }

  generate(ctx: BarContext): Partial<Record<Part, NoteEvent[] | null>> {
    const out = this.fallback.generate(ctx);
    const cfg = this.getConfig();
    const canUseNeural =
      cfg.enabled &&
      ctx.kind === "play" &&
      ctx.bpb === 4 &&
      ctx.parts.includes("bass");

    let usedNeural = false;
    if (canUseNeural) {
      const targetRoot = ctx.slots[0]?.chord.root;
      const p = this.prefetched;
      if (p && p.bar === ctx.bar && targetRoot !== undefined && p.chordRoot === targetRoot) {
        out.bass = p.events;
        usedNeural = true;
        this.stats.active = true;
        this.stats.hits++;
        this.stats.lastLatencyMs = p.latencyMs;
        this.stats.lastStyle = p.style;
        this.stats.lastNotes = p.events.length;
        this.stats.lastError = null;
      } else {
        this.stats.fallbacks++;
      }
      this.prefetched = null;
      this.onStatus?.({ ...this.stats });
    } else if (!cfg.enabled && this.stats.active) {
      this.stats.active = false;
      this.onStatus?.({ ...this.stats });
    }

    // Record this committed bar into our rolling 4-bar context window
    if (ctx.kind === "play" && ctx.bpb === 4) {
      const barEvents: NoteEvent[] = [];
      for (const part of ctx.parts) {
        const evs = out[part];
        if (evs) barEvents.push(...evs);
      }
      this.history.push({
        bar: ctx.bar,
        chord: ctx.slots[0]?.chord.symbol ?? "N",
        events: barEvents,
      });
      if (this.history.length > 4) this.history.shift();
    }

    // Asynchronously prefetch bar + 1 (we have ~4 full beats before it's needed!)
    if (cfg.enabled && !this.stopped && ctx.bpb === 4 && ctx.kind !== "ending") {
      const nextChord = ctx.kind === "count_in" ? ctx.firstChord : ctx.next;
      if (nextChord && (ctx.kind === "play" || ctx.lastBarOfSection)) {
        const nextBar = ctx.bar + 1;
        this.prefetchNext(nextBar, nextChord.symbol, nextChord.root, ctx, cfg, !usedNeural && ctx.kind === "count_in");
      }
    }

    return out;
  }

  private prefetchNext(
    nextBar: number,
    chordSymbol: string,
    chordRoot: number,
    ctx: BarContext,
    cfg: NeuralBassConfig,
    coldStart: boolean,
  ): void {
    if (this.pendingBar === nextBar) return;
    this.abort?.abort();
    const ac = new AbortController();
    this.abort = ac;
    this.pendingBar = nextBar;

    const styleChanged = this.lastStyleRequested !== null && this.lastStyleRequested !== cfg.style;
    this.lastStyleRequested = cfg.style;

    const payload = {
      bars: this.history.map((h) => ({ chord: h.chord, events: h.events })),
      bpb: ctx.bpb,
      target_chord: chordSymbol,
      genre: ctx.genre.id,
      style: cfg.style === "AUTO" ? null : cfg.style,
      energy: ctx.level,
      movement: cfg.movement === "AUTO" ? "AUTO" : Number(cfg.movement),
      cfg_scale: cfg.cfgScale ?? (cfg.style !== "AUTO" ? 1.8 : 1.4),
      temp_pos: cfg.tempPos ?? 0.65,
      temp_pitch: cfg.tempPitch ?? 0.95,
      cold_start: coldStart || styleChanged,
    };

    const endpoint = cfg.endpoint ?? "api/relay/bass/generate";
    const timer = setTimeout(() => ac.abort(), 1400);

    fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: ac.signal,
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as {
          events?: NoteEvent[];
          latency_ms?: number;
          style?: string;
        };
      })
      .then((data) => {
        if (this.stopped || ac.signal.aborted) return;
        const events: NoteEvent[] = Array.isArray(data.events)
          ? data.events.map((e) => ({
              start: Number(e.start),
              dur: Number(e.dur),
              note: Number(e.note),
              vel: Number(e.vel),
              part: "bass" as const,
            }))
          : [];
        this.prefetched = {
          bar: nextBar,
          chordSymbol,
          chordRoot,
          events,
          latencyMs: Number(data.latency_ms ?? 0),
          style: String(data.style ?? cfg.style),
        };
        this.stats.lastError = null;
      })
      .catch((err) => {
        if (ac.signal.aborted || this.stopped) return;
        this.stats.lastError = err instanceof Error ? err.message : String(err);
        this.onStatus?.({ ...this.stats });
      })
      .finally(() => {
        clearTimeout(timer);
        if (this.pendingBar === nextBar) this.pendingBar = null;
      });
  }
}
