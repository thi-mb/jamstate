// RoleRealizer for Dom (bass) backed by the Phase 2 neural accompaniment model
// served behind /api/relay/bass/generate.
//
// Plugs directly into PR #43's Ensemble / realizeRole seam (ADR-0027):
// - Pure during draft/realize: returns prefetched notes + nextMemory (marked
//   `recorded: true` so CommitRecord preserves them for exact offline replay),
//   or null to fall back transparently to rule-based `realizeRole("bass", ...)`.
// - Honors Ensemble directives: yields to intentional rests, micro-snaps to
//   June's agreed kick when `action === "align"`, and validates against ALL
//   performed chord slots (catching Follow Me pivots, section jumps, and PR #43
//   tritone substitutions automatically).
// - Post-commit observer (`onBarCommitted`) records ONLY heard (unmuted on Stage)
//   roles + cutoff-gated player observations into Dom's 4-bar rolling history,
//   then asynchronously prefetches bar N+1 (~2,000 ms ahead of deadline).

import type { ChordSlot } from "./chart";
import type { BarContext, CommittedBar } from "./engine";
import { KICK_SNAP, type Realized } from "./groove";
import type { Observation, RoleAction, RoleDirective, RoleMemory, RoleRealizer } from "./musicians";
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
  bandEvents: NoteEvent[];
  playerEvents: NoteEvent[];
}

interface PrefetchedBar {
  bar: number;
  slotRoots: number[];
  events: NoteEvent[];
  latencyMs: number;
  style: string;
}

const EPS = 1e-6;

/**
 * Collision-safe kick alignment for neural bass lines: moves a bass attack onto
 * June's agreed kick when it sits within `KICK_SNAP` (1/32 beat) and wouldn't
 * stack onto an adjacent note, then trims durations to stay monophonic.
 */
export function alignNeuralToKick(events: readonly NoteEvent[], kicks: readonly number[]): { events: NoteEvent[]; changed: boolean } {
  let changed = false;
  const out = events.map((e) => ({ ...e }));
  for (let i = 0; i < out.length; i++) {
    const e = out[i];
    let near: number | undefined;
    for (const k of kicks) {
      if (Math.abs(k - e.start) <= KICK_SNAP + EPS && (near === undefined || Math.abs(k - e.start) < Math.abs(near - e.start))) {
        near = k;
      }
    }
    if (near === undefined || near === e.start) continue;
    const prevStart = i > 0 ? out[i - 1].start : -Infinity;
    const nextStart = i + 1 < out.length ? out[i + 1].start : Infinity;
    if (near - prevStart < 0.06 || nextStart - near < 0.06) continue;
    out[i] = { ...e, start: near };
    changed = true;
  }
  if (changed) {
    for (let i = 0; i + 1 < out.length; i++) {
      const gap = out[i + 1].start - out[i].start;
      if (out[i].dur > gap) out[i] = { ...out[i], dur: Math.max(0.05, gap * 0.95) };
    }
  }
  return { events: out, changed };
}

export class NeuralBassRealizer {
  private history: BarSnapshot[] = [];
  private prefetched: PrefetchedBar | null = null;
  private pendingBar: number | null = null;
  private servedBar: number | null = null;
  private abort: AbortController | null = null;
  private stopped = false;
  private lastStyleRequested: string | null = null;
  private lastLevel: number | null = null;
  private lastHasDrums: boolean | null = null;

  readonly stats: NeuralBassStatus = {
    active: false,
    lastLatencyMs: null,
    lastStyle: null,
    lastNotes: 0,
    hits: 0,
    fallbacks: 0,
    lastError: null,
  };

  /** Bound RoleRealizer callback for `EngineOptions.realizers.bass`. */
  readonly realizer: RoleRealizer = (ctx, memory, directive) => this.realize(ctx, memory, directive);

  /** Bound post-commit callback for `EngineOptions.onBarCommitted`. */
  readonly onBarCommitted = (committed: CommittedBar): void => this.commit(committed);

  constructor(
    private getConfig: () => NeuralBassConfig,
    private onStatus?: (status: NeuralBassStatus) => void,
  ) {}

  /**
   * Fallback hook for when "Musicians listen to each other" is off (no
   * Ensemble observations): attaches bar-end player notes to bar `bar`.
   */
  observePlayerNotes(bar: number, notes: { start: number; dur: number; note: number; vel: number }[]): void {
    if (!notes.length) return;
    const snap = this.history.find((h) => h.bar === bar);
    if (!snap) return;
    snap.playerEvents = notes.map((n) => ({
      start: n.start,
      dur: n.dur,
      note: n.note,
      vel: n.vel,
      part: "player" as const,
    }));
  }

  /** Cancel any in-flight prefetch when playback stops. */
  stop(): void {
    this.stopped = true;
    this.abort?.abort();
    this.abort = null;
    this.pendingBar = null;
    this.prefetched = null;
    this.servedBar = null;
    this.lastLevel = null;
    this.lastHasDrums = null;
  }

  private rootsMatch(p: PrefetchedBar, slots: readonly ChordSlot[]): boolean {
    if (p.slotRoots.length !== slots.length) return false;
    return p.slotRoots.every((r, i) => r === slots[i].chord.root);
  }

  /**
   * Pure draft-time realizer: never mutates history or triggers network I/O, so
   * dropped/retried Ensemble drafts (e.g. harmony root-change retries) stay safe.
   */
  realize(ctx: BarContext, memory: RoleMemory, directive: RoleDirective): Realized | null {
    const cfg = this.getConfig();
    if (!cfg.enabled || ctx.kind !== "play" || ctx.bpb !== 4 || directive.action === "rest") {
      if (this.servedBar === ctx.bar) this.servedBar = null;
      return null;
    }

    const p = this.prefetched;
    if (!p || p.bar !== ctx.bar || !this.rootsMatch(p, ctx.slots)) {
      if (this.servedBar === ctx.bar) this.servedBar = null;
      return null;
    }

    let events = p.events.map((e) => ({ ...e }));
    let played: RoleAction = "keep";
    if (directive.action === "align" && directive.plan?.kick?.length) {
      const aligned = alignNeuralToKick(events, directive.plan.kick);
      if (aligned.changed) {
        events = aligned.events;
        played = "align";
      }
    }
    this.servedBar = ctx.bar;
    const lastNote = events.length ? events[events.length - 1].note : memory.last;
    return {
      events,
      nextMemory: { ...memory, ...(lastNote !== undefined ? { last: lastNote } : {}) },
      played,
      recorded: true,
    };
  }

  /**
   * Called once per committed bar after publish. Updates status telemetry,
   * records ONLY heard (unmuted) band roles + cutoff-gated player observations
   * into the 4-bar history window, and prefetches bar + 1 asynchronously.
   */
  commit(committed: CommittedBar): void {
    const { ctx, byPart, heard, slots, nextSlots, observations, commit: rec } = committed;
    const cfg = this.getConfig();
    const bassActive = ctx.parts.includes("bass");
    const canUseNeural = cfg.enabled && ctx.kind === "play" && ctx.bpb === 4 && bassActive && rec?.played.bass !== "rest";
    const usedNeural = rec ? Boolean(rec.notes?.bass) : this.servedBar === ctx.bar;

    if (canUseNeural) {
      if (usedNeural && this.prefetched && this.prefetched.bar === ctx.bar) {
        this.stats.active = true;
        this.stats.hits++;
        this.stats.lastLatencyMs = this.prefetched.latencyMs;
        this.stats.lastStyle = this.prefetched.style;
        this.stats.lastNotes = (byPart.bass ?? this.prefetched.events).length;
        this.stats.lastError = null;
      } else {
        this.stats.fallbacks++;
      }
      this.onStatus?.({ ...this.stats });
    } else if (!cfg.enabled && this.stats.active) {
      this.stats.active = false;
      this.onStatus?.({ ...this.stats });
    }

    if (this.prefetched && this.prefetched.bar <= ctx.bar) this.prefetched = null;
    if (this.servedBar !== null && this.servedBar <= ctx.bar) this.servedBar = null;

    if (ctx.kind === "play" && ctx.bpb === 4) {
      // Only feed roles the player actually hears on Stage (excluding muted/un-soloed parts!),
      // while always keeping Dom's own committed bassline for rhythmic continuity.
      const heardSet = new Set<Part>(heard);
      if (bassActive) heardSet.add("bass");
      const bandEvents: NoteEvent[] = [];
      for (const part of heardSet) {
        const evs = byPart[part];
        if (evs) bandEvents.push(...evs);
      }
      this.history.push({
        bar: ctx.bar,
        chord: slots[0]?.chord ?? ctx.slots[0]?.chord.symbol ?? "N",
        bandEvents,
        playerEvents: [],
      });
      if (this.history.length > 4) this.history.shift();

      if (observations?.length) {
        this.syncObservations(observations, ctx.bpb);
      }
    }

    // Track section / energy / drum-layer transitions so the bass server can
    // break self-history inertia cleanly at musical boundaries.
    const hasDrums = heard.includes("drums");
    const levelDelta = this.lastLevel !== null ? ctx.level - this.lastLevel : 0;
    const drumsChanged = this.lastHasDrums !== null && hasDrums !== this.lastHasDrums;
    if (ctx.kind === "play") {
      this.lastLevel = ctx.level;
      this.lastHasDrums = hasDrums;
    }

    // Prefetch bar + 1 once we have >= 1 real played bar in history
    // (skip count-in cold start so Bar 1 establishes the band's pocket & key cleanly!)
    if (cfg.enabled && !this.stopped && ctx.bpb === 4 && ctx.kind === "play" && this.history.length > 0 && nextSlots?.length) {
      const nextBarInPhrase = ctx.lastBarOfSection ? 0 : (ctx.barInPhrase + 1) % Math.max(1, ctx.phraseBars);
      const phraseTurnaround = !ctx.lastBarOfSection && nextBarInPhrase === Math.max(1, ctx.phraseBars) - 1;
      this.prefetchNext(ctx.bar + 1, nextSlots, ctx, cfg, {
        coldStart: false,
        hasDrums,
        sectionChange: ctx.lastBarOfSection,
        phraseTurnaround,
        drumsChanged,
        levelDelta,
      });
    }
  }

  /** Map PR #43's cutoff-gated player observations onto the bars in our rolling history. */
  private syncObservations(observations: readonly Observation[], bpb: number): void {
    for (const h of this.history) {
      const start = h.bar * bpb;
      const end = start + bpb;
      const evs: NoteEvent[] = [];
      for (const o of observations) {
        if (o.onset < start || o.onset >= end) continue;
        evs.push({
          start: o.onset - start,
          dur: Math.max(0.05, Math.min(o.dur, end - o.onset)),
          note: o.note,
          vel: o.vel,
          part: "player",
        });
      }
      if (evs.length) h.playerEvents = evs;
    }
  }

  private prefetchNext(
    nextBar: number,
    nextSlots: readonly ChordSlot[],
    ctx: BarContext,
    cfg: NeuralBassConfig,
    hints: {
      coldStart: boolean;
      hasDrums: boolean;
      sectionChange: boolean;
      phraseTurnaround: boolean;
      drumsChanged: boolean;
      levelDelta: number;
    },
  ): void {
    if (this.pendingBar === nextBar) return;
    this.abort?.abort();
    const ac = new AbortController();
    this.abort = ac;
    this.pendingBar = nextBar;

    const styleChanged = this.lastStyleRequested !== null && this.lastStyleRequested !== cfg.style;
    this.lastStyleRequested = cfg.style;
    const slotRoots = nextSlots.map((s) => s.chord.root);

    const payload = {
      bars: this.history.map((h) => ({
        chord: h.chord,
        events: [...h.bandEvents, ...h.playerEvents],
      })),
      bpb: ctx.bpb,
      target_chord: nextSlots[0].chord.symbol,
      target_slots: nextSlots.map((s) => ({ start: s.start, dur: s.dur, symbol: s.chord.symbol })),
      genre: ctx.genre.id,
      style: cfg.style === "AUTO" ? null : cfg.style,
      level: ctx.level,
      movement: cfg.movement === "AUTO" ? "AUTO" : Number(cfg.movement),
      cfg_scale: cfg.cfgScale ?? (cfg.style !== "AUTO" ? 1.65 : 1.35),
      temp_pos: cfg.tempPos ?? 0.65,
      temp_pitch: cfg.tempPitch ?? 0.78,
      cold_start: hints.coldStart || styleChanged,
      has_drums: hints.hasDrums,
      section_change: hints.sectionChange,
      phrase_turnaround: hints.phraseTurnaround,
      drums_changed: hints.drumsChanged,
      level_delta: hints.levelDelta,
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
          slotRoots,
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
