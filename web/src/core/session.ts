// Session recording and replay. A session file holds everything needed to
// run the same jam again offline: the chart, genre, seed and settings, the
// player's notes with beat stamps, every outside change to the band (moves,
// genre and swing switches) stamped with the bar it arrived in, and a
// summary plus a hash of what the band played in each bar.
//
// Replay has two modes:
// - exact: feed the recorded changes back in; the band must play the same
//   notes (same hashes). This is the regression check for groove changes.
// - with a leader: feed only the player's notes (and the player's own
//   buttons) and let a leader decide again, for scoring leaders (v0.3).
// Format: ADR-0014.

import { bandJSON, defaultBand, parseBand, type Band, type BandJSON } from "./band";
import { loadChart, type ChartJSON } from "./chart";
import { Conductor, type Leader, type LeaderReply } from "./conductor";
import { checkCommits, COMMITS_FORMAT, toSessionCommit, type SessionCommit, type SessionCommits } from "./commits";
import { Engine, type BarPlan, type Control, type GovernorConfig } from "./engine";
import { NoteTracker } from "./features";
import { getGenre } from "./genres";
import type { Personality } from "./leading";
import { NO_LISTENING, parseListening } from "./listening";
import type { Calibration } from "./audio/listener";
import { barHash } from "./rand";
import { V01_PARTS } from "./types";

export const SESSION_FORMAT = "jamstate-session/0.1";

/** What the band did in one bar. */
export interface SessionBar {
  bar: number;
  kind: BarPlan["kind"];
  section: string;
  bar_in_section: number;
  chords: string[];
  /** The chords the band played when it agreed on something other than the written ones (v0.7.1), and why; left out otherwise. */
  performed?: string[];
  reason?: string;
  intensity: number;
  level: number;
  feel: string;
  genre: string;
  swing: number;
  layers: string[];
  stingers: string[];
  moves: string[];
  /** Hash of every note the band played in the bar. */
  hash: string;
}

/**
 * [beat, note, velocity, availableBeat?]; velocity 0 is a note off. Beats count
 * from the start of bar 0 (the count-in, if any). The fourth is the beat the
 * event reached the band, when that was later than the event itself (a late
 * pitch estimate from the audio input, a MIDI message that took a moment): it
 * is left out when the event was available as it happened, and in every file
 * from before v0.7.1.
 */
export type PlayerEvent = [beat: number, note: number, vel: number, available?: number];

/** The beat a recorded player event became available to the band: its own, unless the file says later. */
export const availableOf = (e: PlayerEvent): number => Math.max(e[0], e[3] ?? e[0]);

/** Hand a recorded player event to a tracker the way the page did live, with the beat it was heard. */
export function playTo(tracker: NoteTracker, e: PlayerEvent): void {
  const [beat, note, vel] = e;
  if (vel > 0) tracker.noteOn(beat, note, vel, availableOf(e));
  else tracker.noteOff(beat, note, availableOf(e));
}

/** How the player played (v0.5). Missing in older files: MIDI or the computer keys. */
export interface SessionInput {
  kind: "midi" | "audio";
  /** Audio: the device's label, the channel (1, 2 or both), what the detector listened for, and its calibration. */
  device?: string;
  channel?: string;
  mode?: string;
  /** The instrument's tuning (a fretboard tuning id). */
  tuning?: string;
  detector?: string;
  calibration?: Calibration;
  /** The bleed gate was on (speakers): the band's mix was taken out of what the detector heard (ADR-0025). */
  gate?: boolean;
  /**
   * The raw audio, when kept (16 kHz mono WAV beside the session): its file
   * name and, per bar, where the bar starts in it (seconds), so the detector
   * can be run again over a recorded jam (ADR-0023).
   */
  audio?: { file: string; rate: number; bar_starts: number[] };
}

export interface SessionFile {
  format: typeof SESSION_FORMAT;
  created: string;
  title: string;
  chart: ChartJSON;
  /** The genre at the start (the chart's, or the one picked in the page). */
  genre: string;
  swing: number | null;
  /** The lineup at the start (v0.2). Missing in older files: drums, bass and keys on their default sounds. */
  band?: BandJSON;
  seed: number;
  count_in: number;
  config: Partial<GovernorConfig>;
  /** Which leader played ("rules", "llm", "none"); informational. */
  leader: string;
  every_bars: number;
  player: PlayerEvent[];
  controls: Control[];
  bars: SessionBar[];
  /**
   * Listening groups in the leader's summary (v0.3): the setting at the start
   * (`at` -1) and every change, stamped with the last bar played. Missing in
   * older files: none (the v0.2 summary).
   */
  listening?: { at: number; groups: string }[];
  /** The bandleader's personality at the start (v0.4); changes are in the controls. Missing: the governor as configured. */
  personality?: Personality;
  /** How much the player's energy counted at the start (v0.7); changes are in the controls. Missing: 1. */
  sensitivity?: number;
  /**
   * Musician policies (v0.7.1), playing from the first bar: the policy version.
   * A later switch is a "musicians" control and lands on the bar after its `at`.
   * Missing (every older file): the v0.7 generators.
   */
  musicians?: { version: number };
  /**
   * What each bar the musicians played decided (v0.7.1): the commit records
   * (commits.ts). Missing in every file from before, and when the musicians
   * never played: such a file is replayed from the player's notes alone.
   */
  commits?: SessionCommits;
  /** How the player played (v0.5); missing: MIDI or keys. */
  input?: SessionInput;
  /** The player's rating of a blind-test jam (see brain/blind.ts). */
  rating?: { stars: number; note?: string; fallback?: boolean };
}

export interface SessionSetup {
  chart: ChartJSON;
  genre: string;
  swing: number | null;
  band: Band;
  seed: number;
  countIn: number;
  config: Partial<GovernorConfig>;
  leader: string;
  everyBars: number;
  /** Listening groups at the start ("position,harmony", "none"). */
  listening?: string;
  /** The bandleader's personality at the start (v0.4). */
  personality?: Personality;
  /** How much the player's energy counts at the start (v0.7); 1 when left out. */
  sensitivity?: number;
  /** Musician policies from the first bar (v0.7.1). */
  musicians?: { version: number };
  /** Audio input (v0.5). */
  input?: SessionInput;
}

const r4 = (x: number) => Math.round(x * 1e4) / 1e4;

export { barHash };

/** What the band did with the written harmony in a bar, for the summaries: only when it did something. */
export function harmonyNote(plan: BarPlan): { performed?: string[]; reason?: string } {
  const did = plan.commit?.plan.harmony?.length;
  if (!did || !plan.slots) return {};
  const reason = plan.commit!.plan.reason;
  return { performed: plan.slots.map((s) => s.chord), ...(reason ? { reason } : {}) };
}

export function summarizeBar(plan: BarPlan): SessionBar {
  return {
    bar: plan.bar,
    kind: plan.kind,
    section: plan.section,
    bar_in_section: plan.barInSection,
    chords: plan.chords,
    ...harmonyNote(plan),
    intensity: Math.round(plan.intensity * 1000) / 1000,
    level: plan.level,
    feel: plan.feel,
    genre: plan.genre,
    swing: plan.swing,
    layers: plan.layers,
    stingers: plan.stingers,
    moves: plan.moves.filter((m) => m.status === "applied").map((m) => `${m.label} [${m.source}]`),
    hash: barHash(plan.events.filter((e) => e.part !== "player")),
  };
}

/** Collects a live session. The page calls it from the transport and the input handlers. */
export class SessionRecorder {
  private player: PlayerEvent[] = [];
  private bars: SessionBar[] = [];
  private commits: SessionCommit[] = [];
  private listeningLog: { at: number; groups: string }[] = [];
  readonly created = new Date().toISOString();

  constructor(readonly setup: SessionSetup) {
    if (setup.listening !== undefined) this.listeningLog.push({ at: -1, groups: setup.listening });
  }

  /** The player switched listening groups; `at` is the last bar played. */
  listening(at: number, groups: string): void {
    this.listeningLog.push({ at, groups });
  }

  /** `available`: the beat the note reached the band, when later than `beat`. */
  note(beat: number, note: number, vel: number, available?: number): void {
    const at = r4(beat);
    const heard = available === undefined ? at : r4(available);
    this.player.push(heard > at ? [at, note, vel, heard] : [at, note, vel]);
  }

  bar(plan: BarPlan): void {
    this.bars.push(summarizeBar(plan));
    if (plan.commit) this.commits.push(toSessionCommit(plan.commit));
  }

  private audio: SessionInput["audio"] | undefined;

  /** The raw audio was kept: its file name, rate and where each bar starts in it (seconds). */
  keepAudio(file: string, rate: number, barStarts: number[]): void {
    this.audio = { file, rate, bar_starts: barStarts.map(r4) };
  }

  get barCount(): number {
    return this.bars.length;
  }

  finish(engine: Engine): SessionFile {
    const s = this.setup;
    return {
      format: SESSION_FORMAT,
      created: this.created,
      title: s.chart.title,
      chart: s.chart,
      genre: s.genre,
      swing: s.swing,
      band: bandJSON(s.band),
      seed: s.seed,
      count_in: s.countIn,
      config: { ...s.config, holdFreshTarget: engine.config.holdFreshTarget },
      leader: s.leader,
      every_bars: s.everyBars,
      player: [...this.player].sort((a, b) => a[0] - b[0]),
      controls: [...engine.controls],
      bars: [...this.bars],
      ...(this.listeningLog.length ? { listening: [...this.listeningLog] } : {}),
      ...(s.personality ? { personality: s.personality } : {}),
      ...(s.sensitivity !== undefined && s.sensitivity !== 1 ? { sensitivity: s.sensitivity } : {}),
      ...(s.musicians ? { musicians: s.musicians } : {}),
      ...(this.commits.length ? { commits: { format: COMMITS_FORMAT, bars: [...this.commits] } } : {}),
      ...(s.input ? { input: this.audio ? { ...s.input, audio: this.audio } : s.input } : {}),
    };
  }
}

/** Throws if the file isn't a session this version can replay. */
export function checkSession(raw: unknown): SessionFile {
  const f = raw as SessionFile;
  if (!f || typeof f !== "object" || f.format !== SESSION_FORMAT) throw new Error(`not a ${SESSION_FORMAT} file`);
  for (const k of ["chart", "player", "controls", "bars"] as const) if (!f[k]) throw new Error(`session has no ${k}`);
  checkCommits(f.commits);
  return f;
}

/** The lineup a session started with. */
export function sessionBand(f: SessionFile): Band {
  if (f.band === undefined) return defaultBand(V01_PARTS);
  const errs: string[] = [];
  const band = parseBand(f.band, "band", errs);
  if (errs.length) throw new Error(`session band: ${errs.join("; ")}`);
  return band;
}

/** Build an engine set up like the recorded one. `controls` are replayed at their bars. */
export function sessionEngine(f: SessionFile, controls: Control[]): Engine {
  return new Engine(loadChart(f.chart), {
    seed: f.seed,
    genre: getGenre(f.genre),
    swing: f.swing,
    band: sessionBand(f),
    countIn: f.count_in,
    // Files from before v0.3 don't say: they were played with the chart always nudging.
    config: { holdFreshTarget: false, ...f.config },
    script: controls,
    personality: f.personality,
    sensitivity: f.sensitivity,
    musicians: f.musicians,
  });
}

export interface ReplayResult {
  bars: SessionBar[];
  plans: BarPlan[];
  /** Bars whose notes differ from the recording (exact mode only). */
  mismatches: { bar: number; expected: string; got: string }[];
  /** Leader turns taken (leader mode only). */
  decisions: number;
}

/** Sources of moves that came from the player rather than a leader. */
export const PLAYER_SOURCES = new Set(["you", "cue"]);

/**
 * Replay a session offline. Without a leader the recorded changes are fed
 * back in and every bar is compared with the recording. With a leader, only
 * the player's notes and the player's own moves are kept, and the leader
 * decides again; it is asked at the same points as live, and its answer
 * lands on the next bar not yet committed (one bar later than the rule
 * leader live, about the same as the LLM).
 */
export async function replaySession(f: SessionFile, opts: { leader?: Leader; everyBars?: number; bars?: number } = {}): Promise<ReplayResult> {
  const total = opts.bars ?? f.bars.length;
  const exact = !opts.leader;
  const controls = exact ? f.controls : f.controls.filter((c) => c.kind !== "moves" || PLAYER_SOURCES.has(c.source));
  const engine = sessionEngine(f, controls);
  const bpb = engine.chart.beatsPerBar;
  const plans: BarPlan[] = [];
  let decisions = 0;
  let pending: Promise<unknown> | null = null;
  const leader: Leader | null = opts.leader
    ? {
        decide: (ctx) => {
          decisions++;
          const r = opts.leader!.decide(ctx);
          if (r instanceof Promise) pending = r.catch(() => null);
          return r as Promise<LeaderReply> | LeaderReply;
        },
      }
    : null;
  const conductor = new Conductor(engine, leader, opts.everyBars ?? f.every_bars);
  conductor.listening = { ...NO_LISTENING };
  const listening = f.listening ?? [];
  let li = 0;
  const tracker = new NoteTracker();
  let pi = 0;
  const feed = (until: (beat: number) => boolean) => {
    for (; pi < f.player.length && until(f.player[pi][0]); pi++) playTo(tracker, f.player[pi]);
  };
  // The musicians hear what the player had played by each bar's commit deadline, as live. The recording stands in for the
  // player, so the same notes are given them early; a session without musicians feeds only what the conductor reads.
  const musicians = !!f.musicians || controls.some((c) => c.kind === "musicians" && c.on);
  if (musicians) engine.listenTo(tracker);
  const commit = () => {
    if (plans.length >= total) return;
    if (musicians) {
      const cutoff = engine.cutoffFor(engine.upcomingBar);
      feed((beat) => beat <= cutoff);
    }
    const p = engine.nextBar();
    if (p) plans.push(p);
  };

  // Live, bar k+1 is committed before bar k ends; keep that one-bar lead.
  commit();
  commit();
  for (let k = 0; k < plans.length; k++) {
    const end = (k + 1) * bpb;
    feed((beat) => beat < end);
    // Listening changes made while this bar played (stamped with the bar before).
    for (; li < listening.length && listening[li].at < plans[k].bar; li++) conductor.listening = parseListening(listening[li].groups);
    conductor.barFinished(plans[k], tracker.bar(k * bpb, bpb));
    if (pending) {
      await pending;
      await Promise.resolve();
      pending = null;
    }
    commit();
  }

  const bars = plans.map(summarizeBar);
  const mismatches = exact
    ? bars.flatMap((b, i) => (f.bars[i] && f.bars[i].hash !== b.hash ? [{ bar: b.bar, expected: f.bars[i].hash, got: b.hash }] : []))
    : [];
  return { bars, plans, mismatches, decisions };
}
