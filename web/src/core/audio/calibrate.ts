// The calibration screen's arithmetic (v0.5, ADR-0023): from a few seconds
// of silence, soft playing and hard playing, the noise gate and the levels
// that map to velocity; from playing along to clicks, the input latency.

import type { Calibration } from "./listener";

const quantile = (xs: number[], q: number) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const i = q * (s.length - 1);
  const lo = Math.floor(i);
  return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (i - lo);
};

export interface LevelTake {
  /** The listener's level (dBFS) every hop while the step ran. */
  levels: number[];
  /** Peaks of the onsets it heard. */
  peaks: number[];
}

/**
 * Gate 8 dB over the silence's loud end (never under -80 or over -30); soft
 * and hard from the median onset peaks of each step (the loud end of the
 * level when it heard no onsets), at least 6 dB apart.
 */
export function calibrateLevels(silence: number[], soft: LevelTake, hard: LevelTake, base: Calibration): Calibration {
  const noise = quantile(silence, 0.95);
  const gateDb = Math.round(Math.max(-80, Math.min(-30, (Number.isFinite(noise) ? noise : base.gateDb - 8) + 8)));
  const peak = (t: LevelTake) => (t.peaks.length ? quantile(t.peaks, 0.5) : quantile(t.levels, 0.9));
  let softDb = peak(soft);
  let hardDb = peak(hard);
  if (!Number.isFinite(softDb)) softDb = base.softDb;
  if (!Number.isFinite(hardDb)) hardDb = base.hardDb;
  softDb = Math.max(softDb, gateDb + 3);
  if (hardDb < softDb + 6) hardDb = softDb + 6;
  return { ...base, gateDb, softDb: Math.round(softDb), hardDb: Math.round(hardDb) };
}

/**
 * How late (seconds) an answer to a click may come and still be that click's:
 * under the 0.6 s between clicks, so it is never the next one's. Input and
 * output delay add up here; 280 ms together has been seen on a real setup.
 */
const ANSWER = { from: -0.14, to: 0.45 };
/** Answers this close to each other are the same delay. */
const AGREE = 0.06;

/** The delay most clicks were answered with: each click's onset at that delay, less the click. A stray onset (a string let go) doesn't agree with the rest. */
export function tapOffsets(clicks: number[], onsets: number[]): number[] {
  const all = clicks.map((c) => onsets.map((o) => o - c).filter((d) => d >= ANSWER.from && d <= ANSWER.to));
  const near = (d: number) => all.flatMap((ds) => (ds.length ? [ds.reduce((b, x) => (Math.abs(x - d) < Math.abs(b - d) ? x : b))] : [])).filter((x) => Math.abs(x - d) <= AGREE);
  return all.flat().map(near).reduce((best, x) => (x.length > best.length ? x : best), []);
}

/**
 * Input latency from playing along to clicks: the median delay of the answers,
 * less the output latency (the player heard each click that much late). Null
 * with fewer than four answers that agree.
 */
export function latencyFromTaps(clicks: number[], onsets: number[], outputLatency: number): number | null {
  const offsets = tapOffsets(clicks, onsets);
  if (offsets.length < 4) return null;
  return Math.max(0, quantile(offsets, 0.5) - outputLatency);
}
