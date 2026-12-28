// What a session file keeps of each bar the musicians played (v0.7.1): the
// commit record, written small. A record names the plan the roles played, what
// each of them actually did (a rest and a fallback included, and the roles that
// played nothing at all), the memory each committed, the cutoff the bar was
// prepared from and a reference to the evidence it heard, and the hashes of its
// notes and of its plan. Played back, the records stand in for the policies:
// the engine realizes each role from them and arrives at the same bar.
//
// Everything a reader can work out is left out: the plan's id (`bar.revision`),
// its bar, its active roles (the roles in `played`) and, when everyone was
// heard, who was heard.

import type { Resolving } from "./harmony";
import type { CommitRecord, EnsemblePlan, EvidenceRef, FallbackCode, Memories, PlayedAction } from "./musicians";
import { PARTS, type NoteEvent, type Part } from "./types";

/** The shape of the records in a file. A newer build's records are refused, not read as these. */
export const COMMITS_FORMAT = 1;

/** The plan as a file keeps it: what the record's own fields already say is left out. */
export type SessionPlan = Omit<EnsemblePlan, "id" | "bar" | "revision" | "active" | "heard"> & { revision?: number; heard?: Part[] };

/** One bar's commit record, as written to a session file. */
export interface SessionCommit {
  bar: number;
  plan: SessionPlan;
  played: Partial<Record<Part, PlayedAction>>;
  fallbacks?: Partial<Record<Part, FallbackCode>>;
  fallbackDetail?: Partial<Record<Part, string>>;
  memory: Memories;
  cutoff?: number;
  evidence?: EvidenceRef;
  resolving?: Resolving;
  notes?: Partial<Record<Part, NoteEvent[]>>;
  hash: string;
  planHash: string;
}

/** The records of a session. */
export interface SessionCommits {
  format: number;
  bars: SessionCommit[];
}

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const inOrder = (parts: readonly Part[]): Part[] => PARTS.filter((p) => parts.includes(p));
const same = (a: readonly Part[], b: readonly Part[]) => a.length === b.length && a.every((p, i) => p === b[i]);

/** A commit record in the form a session file keeps it. */
export function toSessionCommit(c: CommitRecord): SessionCommit {
  const { id: _id, bar: _bar, revision, active, heard, ...rest } = c.plan;
  const plan: SessionPlan = { ...clone(rest), ...(revision ? { revision } : {}), ...(same(heard, active) ? {} : { heard: [...heard] }) };
  return {
    bar: c.bar,
    plan,
    played: { ...c.played },
    ...(c.fallbacks ? { fallbacks: { ...c.fallbacks } } : {}),
    ...(c.fallbackDetail && Object.keys(c.fallbackDetail).length ? { fallbackDetail: { ...c.fallbackDetail } } : {}),
    memory: clone(c.memory),
    ...(c.cutoff !== undefined ? { cutoff: c.cutoff } : {}),
    ...(c.evidence ? { evidence: clone(c.evidence) } : {}),
    ...(c.resolving ? { resolving: { ...c.resolving } } : {}),
    ...(c.notes && Object.keys(c.notes).length ? { notes: clone(c.notes) } : {}),
    hash: c.hash,
    planHash: c.planHash,
  };
}

/** A record read back from a session file, as the engine and the tests have it: the other direction of toSessionCommit. */
export function fromSessionCommit(s: SessionCommit): CommitRecord {
  const active = inOrder(Object.keys(s.played) as Part[]);
  const { revision = 0, heard, ...rest } = s.plan;
  const plan: EnsemblePlan = { id: `${s.bar}.${revision}`, bar: s.bar, revision, active, heard: heard ? [...heard] : [...active], ...clone(rest) };
  return {
    planId: plan.id,
    bar: s.bar,
    plan,
    played: { ...s.played },
    ...(s.fallbacks ? { fallbacks: { ...s.fallbacks } } : {}),
    ...(s.fallbackDetail ? { fallbackDetail: { ...s.fallbackDetail } } : {}),
    memory: clone(s.memory),
    ...(s.cutoff !== undefined ? { cutoff: s.cutoff } : {}),
    ...(s.evidence ? { evidence: clone(s.evidence) } : {}),
    ...(s.resolving ? { resolving: { ...s.resolving } } : {}),
    ...(s.notes && Object.keys(s.notes).length ? { notes: clone(s.notes) } : {}),
    hash: s.hash,
    planHash: s.planHash,
  };
}

/** Throws if a session's commit records are not ones this build can read. */
export function checkCommits(raw: unknown): SessionCommits | undefined {
  if (raw === undefined) return undefined;
  const c = raw as SessionCommits;
  if (!c || typeof c !== "object" || !Array.isArray(c.bars)) throw new Error("session commit records are malformed");
  if (c.format !== COMMITS_FORMAT) throw new Error(`session commit records are in format ${c.format} (this build reads ${COMMITS_FORMAT})`);
  for (const b of c.bars) if (!b || typeof b.bar !== "number" || !b.plan || !b.played || !b.memory) throw new Error(`session commit record for bar ${b?.bar} is malformed`);
  return c;
}

/** A session's records by bar. */
export function commitsByBar(c: SessionCommits | undefined): Map<number, CommitRecord> {
  return new Map((c?.bars ?? []).map((s) => [s.bar, fromSessionCommit(s)]));
}
