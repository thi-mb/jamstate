// June (drums) played by the neural drummer behind /api/relay/drums/generate.
//
// She plugs into the same RoleRealizer seam as Dom (ADR-0027). The difference
// is what can change between asking for a bar and playing it: the level, a
// fill, a crash. A drummer can't be a bar late to those, so June is asked for
// the bar in several versions at once (as expected, with a fill, with a crash,
// a level up, a level down) and the one that fits is played when the bar is
// due. What no version covers (a riser, the final hit, a catch) is put on top
// with the rule-based drummer's own hits, and with no version at all the
// rule-based June plays the bar.

import type { BarContext, CommittedBar, UpcomingBar } from "./engine";
import { catchIn, crashHit, DRUM, finalHit, riser, type Realized, type Window } from "./groove";
import { HeardHistory, HOLD_BARS } from "./heard-history";
import type { RoleDirective, RoleMemory, RoleRealizer } from "./musicians";
import { rngFor } from "./rand";
import type { Feel, NoteEvent } from "./types";

export type NeuralDrumsStyle = "AUTO" | "ROCK" | "JAZZ" | "FUNK" | "BLUES" | "METAL" | "POP" | "LATIN" | "GENERAL";

export interface NeuralDrumsConfig {
  enabled: boolean;
  style: NeuralDrumsStyle;
  endpoint?: string;
}

export interface NeuralDrumsStatus {
  active: boolean;
  lastLatencyMs: number | null;
  lastStyle: string | null;
  lastNotes: number;
  hits: number;
  /** Bars held on her last groove because the new one was late. */
  held: number;
  fallbacks: number;
  lastError: string | null;
}

/** One version of a bar June is asked for. `fill` is its length: none, the last beat, or longer. */
export interface DrumAsk {
  level: number;
  feel: Feel;
  cymbal: "hat" | "ride";
  fill: 0 | 1 | 2;
  crash: boolean;
}

interface Version {
  ask: DrumAsk;
  events: NoteEvent[];
  fill: Window | null;
}

interface Prepared {
  bar: number;
  /** What it was prepared for. A jump, another genre or another style on the way makes it somebody else's bar. */
  section: string;
  genre: string;
  asked: NeuralDrumsStyle;
  /** A fill June plays of her own accord at the end of a phrase: right for a bar nobody asked a fill of. */
  ownFill: boolean;
  versions: Version[];
  latencyMs: number;
  style: string;
}

/**
 * The versions worth having of a bar the engine expects to be `up`. The first
 * is the expected one. `ownFill` is June's own short fill at a phrase's end.
 */
export function versionsFor(up: UpcomingBar, ownFill: boolean): DrumAsk[] {
  const { level, feel, cymbal } = up;
  const asked = up.stingers.includes("fill");
  const crash = up.stingers.includes("crash");
  // A section's last bar has room for a longer fill once the band is up; elsewhere it's the last beat.
  const long: 1 | 2 = (up.lastBarOfSection || up.ending) && level >= 2 ? 2 : 1;
  const fill = asked ? long : ownFill ? 1 : 0;
  const out: DrumAsk[] = [];
  const add = (a: DrumAsk) => {
    if (a.level >= 0 && a.level <= 3 && !out.some((o) => o.level === a.level && o.fill === a.fill && o.crash === a.crash)) out.push(a);
  };
  add({ level, feel, cymbal, fill, crash });
  add({ level, feel, cymbal, fill: 0, crash: false });
  if (!asked) add({ level, feel, cymbal, fill: long, crash: false });
  add({ level: level + 1, feel, cymbal, fill: asked ? long : 0, crash });
  add({ level: level - 1, feel, cymbal, fill: asked ? long : 0, crash });
  if (!crash) add({ level, feel, cymbal, fill: 0, crash: true });
  return out;
}

/** The version that fits the bar as it turned out, or null when none does: a fill that was asked for matters most, then the level, then a crash (which can be added). */
function pick(p: Prepared, ctx: BarContext, catching: boolean): Version | null {
  const wantFill = ctx.stingers.includes("fill") && !ctx.stingers.includes("riser");
  const wantCrash = ctx.stingers.includes("crash");
  let best: Version | null = null;
  let least = Infinity;
  p.versions.forEach((v, i) => {
    const { ask } = v;
    if (ask.feel !== ctx.feel || Math.abs(ask.level - ctx.level) > 1) return;
    const own = i === 0 && p.ownFill && !catching && !wantCrash;
    // A fill counts when it is in the notes, not when it was asked for: the band leaves room for it.
    if (wantFill ? !v.fill : ask.fill && !own) return;
    if (ask.crash && !wantCrash) return;
    const cost = 4 * Math.abs(ask.level - ctx.level) + (ask.crash !== wantCrash ? 1 : 0) + i / 100;
    if (cost < least) (best = v), (least = cost);
  });
  return best;
}

export class NeuralDrumsRealizer {
  /** Eight bars: her model hears the last four, and the server sees from the rest when she is stuck on a pattern. */
  private history = new HeardHistory("drums", 8);
  private prepared: Prepared | null = null;
  /** The last bar that came in time, to hold on to when the next is late. */
  private last: Prepared | null = null;
  private asking: { bar: number; abort: AbortController } | null = null;
  private stopped = false;
  private groove: string | null = null;

  readonly stats: NeuralDrumsStatus = { active: false, lastLatencyMs: null, lastStyle: null, lastNotes: 0, hits: 0, held: 0, fallbacks: 0, lastError: null };

  /** For `EngineOptions.realizers.drums`. */
  readonly realizer: RoleRealizer = (ctx, memory, directive) => this.realize(ctx, memory, directive);

  /** For `EngineOptions.onBarCommitted`. */
  readonly onBarCommitted = (committed: CommittedBar): void => this.commit(committed);

  constructor(
    private getConfig: () => NeuralDrumsConfig,
    private onStatus?: (status: NeuralDrumsStatus) => void,
  ) {}

  /** The player's notes in a finished bar, for when the musicians' policies are off. */
  observePlayerNotes(bar: number, notes: { start: number; dur: number; note: number; vel: number }[]): void {
    this.history.observe(bar, notes);
  }

  stop(): void {
    this.stopped = true;
    this.asking?.abort.abort();
    this.asking = null;
    this.prepared = null;
    this.last = null;
  }

  /** What there is to play `ctx` from: the bar prepared for it, else her last one while that is fresh enough to hold. */
  private source(ctx: BarContext): Prepared | null {
    const style = this.getConfig().style;
    const p = this.prepared;
    if (p && p.bar === ctx.bar && p.section === ctx.section && p.genre === ctx.genre.id && p.asked === style) return p;
    const l = this.last;
    // Her own fill belonged to that bar: held, she plays the groove.
    return l && ctx.bar > l.bar && ctx.bar - l.bar <= HOLD_BARS && l.genre === ctx.genre.id && l.asked === style ? { ...l, ownFill: false } : null;
  }

  /** Pure: a draft may be dropped or made again. */
  private realize(ctx: BarContext, memory: RoleMemory, directive: RoleDirective): Realized | null {
    const cfg = this.getConfig();
    const p = this.source(ctx);
    if (!cfg.enabled || !p || ctx.kind === "count_in" || ctx.bpb !== 4 || ctx.stingersOnly || directive.action === "rest") return null;
    const reply = directive.action === "catch" && directive.plan?.reply?.role === "drums" ? directive.plan.reply : null;
    const v = pick(p, ctx, !!reply);
    if (!v) return null;
    let events = v.events.map((e) => ({ ...e }));
    let fill = v.fill ?? undefined;
    if (reply) events = catchIn(events, reply, ctx.level);
    if (ctx.stingers.includes("riser")) {
      events = [...events.filter((e) => e.note !== DRUM.snare), ...riser(ctx.bpb)];
      fill = { from: 0, to: ctx.bpb };
    }
    if (ctx.stingers.includes("crash") && !events.some((e) => e.note === DRUM.crash && e.start === 0)) events = crashHit(events, ctx.level);
    events.push(...finalHit(ctx));
    return { events, nextMemory: memory, played: reply ? "catch" : "keep", ...(fill ? { fill: { ...fill } } : {}), recorded: true };
  }

  private commit(c: CommittedBar): void {
    const { ctx, byPart, commit: rec, external } = c;
    const cfg = this.getConfig();
    if (cfg.enabled && ctx.kind !== "count_in" && ctx.bpb === 4 && ctx.parts.includes("drums") && rec?.played.drums !== "rest") {
      const neural = !!(rec ? rec.notes?.drums : external?.drums);
      const from = neural ? this.source(ctx) : null;
      if (from && from === this.prepared) {
        Object.assign(this.stats, { active: true, hits: this.stats.hits + 1, lastLatencyMs: from.latencyMs, lastStyle: from.style, lastNotes: byPart.drums?.length ?? 0, lastError: null });
        this.last = from;
      } else if (from) this.stats.held++;
      else this.stats.fallbacks++;
      this.onStatus?.({ ...this.stats });
    } else if (!cfg.enabled && this.stats.active) {
      this.stats.active = false;
      this.onStatus?.({ ...this.stats });
    }
    if (this.prepared && this.prepared.bar <= ctx.bar) this.prepared = null;
    if (ctx.kind === "play" && ctx.bpb === 4) this.history.push(c);
    if (cfg.enabled && !this.stopped && c.upcoming && ctx.bpb === 4 && ctx.band.drums) this.prepare(c, c.upcoming, cfg);
  }

  private prepare(c: CommittedBar, up: UpcomingBar, cfg: NeuralDrumsConfig): void {
    if (this.asking?.bar === up.bar) return;
    this.asking?.abort.abort();
    const asking = { bar: up.bar, abort: new AbortController() };
    this.asking = asking;
    const { ctx } = c;
    const phraseEnd = up.barInPhrase === ctx.phraseBars - 1 && !up.lastBarOfSection;
    const ownFill = phraseEnd && !up.stingers.includes("fill") && rngFor(ctx.seed, "june-fill", up.bar)() < ctx.genre.drums.phraseFills[up.level];
    const versions = versionsFor(up, ownFill);
    const was = this.groove;
    this.groove = `${up.section} ${up.feel}`;
    const body = {
      bars: this.history.payload(),
      bpb: ctx.bpb,
      bpm: c.bpm,
      genre: ctx.genre.id,
      style: cfg.style === "AUTO" ? null : cfg.style,
      swing: { amount: up.swing, unit: ctx.genre.swingUnit },
      versions,
      // Where a drummer starts a new groove rather than carrying on with the last one.
      new_section: was !== this.groove || up.stingers.includes("crash"),
    };
    const timer = setTimeout(() => asking.abort.abort(), 1400);
    fetch(cfg.endpoint ?? "api/relay/drums/generate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: asking.abort.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { versions?: { events?: NoteEvent[]; fill?: Window | null }[]; latency_ms?: number; style?: string };
        if (this.stopped || asking.abort.signal.aborted) return;
        const got = versions.flatMap((ask, i): Version[] => {
          const v = data.versions?.[i];
          if (!v?.events?.length) return [];
          return [{ ask, fill: v.fill ?? null, events: v.events.map((e) => ({ start: Number(e.start), dur: Number(e.dur), note: Number(e.note), vel: Number(e.vel), part: "drums" })) }];
        });
        if (!got.length) throw new Error("no notes");
        this.prepared = { bar: up.bar, section: up.section, genre: ctx.genre.id, asked: cfg.style, ownFill: ownFill && got[0].ask === versions[0], versions: got, latencyMs: Number(data.latency_ms ?? 0), style: String(data.style ?? cfg.style) };
      })
      .catch((err) => {
        if (this.stopped || (asking.abort.signal.aborted && this.asking !== asking)) return;
        this.stats.lastError = asking.abort.signal.aborted ? "too slow" : err instanceof Error ? err.message : String(err);
        this.onStatus?.({ ...this.stats });
      })
      .finally(() => {
        clearTimeout(timer);
        if (this.asking === asking) this.asking = null;
      });
  }
}
