// Musician policies (v0.7.1, docs/v0.7.1-musician-policies.md). Each role in
// the lineup has a small policy that chooses how that instrument plays one
// bar, and a coordinator that settles what the roles share. The engine stays
// synchronous: the coordinator runs inside Engine.nextBar(), where BarContext
// is assembled, and hands notes back through the same BarPlan path.
//
// One bar goes through four steps:
//   1. snapshot: what every role may know about the bar (immutable);
//   2. propose: each role's policy reads the snapshot and the memory it last
//      committed, and says what it wants to do;
//   3. settle: the coordinator turns the intentions into one plan;
//   4. realize and publish: each role plays the plan from its committed
//      memory, giving back notes and the memory it will have once they sound.
// Memory is stored only when the bar is published (commit), so a draft can be
// dropped, a fallback prepared or a bar retried without changing the next bar.
// Steps 2 and 3 are separate calls (propose, settle) so a test, or a provider
// that answers late, can hand the coordinator intentions of its own.

import type { SlotVoicing } from "./chart";
import type { BarContext, BarKind } from "./engine";
import { settleComping, type CompingSlot } from "./comping";
import { DRUM, initialMemory, realizeRole, type Realized } from "./groove";
import { performedContext, settleHarmony, type HarmonyDecision, type Resolving } from "./harmony";
import type { Substitution } from "./genre";
import { dataHash, rngFor } from "./rand";
import { nameRoles, PARTS, type Feel, type NoteEvent, type Part, type Stinger } from "./types";

/**
 * The policy versions this build plays. 1 keeps every groove (the pass-through);
 * 2 adds the listening policies of drums, bass and keys; 3 adds the harmony the
 * band agrees on (the performed slots); 4 gives the guitar, the pad and the
 * percussion policies of their own, and has keys and guitar share the comping
 * slots by the genre's order. A recording names the version it was made with,
 * and a build plays every version it knows.
 */
export const PASS_THROUGH_VERSION = 1;
export const LISTENING_VERSION = 2;
export const HARMONY_VERSION = 3;
export const COMPING_VERSION = 4;
export const MUSICIAN_VERSIONS: readonly number[] = [PASS_THROUGH_VERSION, LISTENING_VERSION, HARMONY_VERSION, COMPING_VERSION];
/** The policy version a new session starts on. */
export const MUSICIANS_VERSION = COMPING_VERSION;

/**
 * What a role does with its bar: keep its groove, rest, or one of the actions
 * that play to the plan: catch an accent the player keeps leaving open (drums),
 * clear the stretch of the bar another role has the foreground in (a comper),
 * lock to the kick the drummer agreed to (bass). Version 4 adds the ones that
 * support the rest of the band: yield a comping slot the other comper owns
 * (keys, guitar), hold a note across a chord change or release early to clear
 * the player's register (pad), and leave out the accents the kit already has
 * (percussion).
 */
export const ROLE_ACTIONS = ["keep", "rest", "catch", "clear", "align", "yield", "sustain", "release", "thin"] as const;
export type RoleAction = (typeof ROLE_ACTIONS)[number];

/** The actions each role can realize. */
const ACTIONS_OF: Record<Part, readonly RoleAction[]> = {
  drums: ["keep", "rest", "catch"],
  bass: ["keep", "rest", "align"],
  chords: ["keep", "rest", "clear", "yield"],
  guitar: ["keep", "rest", "clear", "yield"],
  pad: ["keep", "rest", "clear", "sustain", "release"],
  percussion: ["keep", "rest", "thin"],
};
/** What a role actually played: its action, or nothing at all when even its groove failed. */
export type PlayedAction = RoleAction | "silent";

/**
 * Why a role played its fallback groove. A stable code, so records compare;
 * the detail (an error's text) is for people and is ignored by comparisons.
 */
export const FALLBACK_CODES = ["policy_failed", "no_intention", "stale", "invalid_action", "realization_failed"] as const;
export type FallbackCode = (typeof FALLBACK_CODES)[number];

/**
 * What a role carries from one committed bar to the next. Plain data, never
 * changed in place. Ages in musical bars; a fresh session starts empty.
 */
export interface RoleMemory {
  /** Bass: the last note it sounded, which the next line leads on from. */
  last?: number;
  /** Keys, guitar, pad: the last voicing, which the next chord is voice-led from. */
  voicing?: number[] | null;
  /** Guitar: the root of its last grip, kept only while the last voicing was a hinted one (guide tones) with no root at its foot. */
  root?: number;
  /**
   * The bar of the role's last foreground reply (increment 2). The one record
   * of reply history: the coordinator reads it to ration replies and rank
   * claims, and no other field repeats it.
   */
  repliedAt?: number;
}

export type Memories = Partial<Record<Part, RoleMemory>>;

/**
 * A chord and the beats it sounds for. A performed slot (increment 3) may say
 * how the compers voice it: the guide tones alone, the guide tones with a b9
 * on top, or the chord a b9 resolves to, with `from` the pitch class of the b9.
 */
export interface SlotSpan {
  start: number;
  dur: number;
  chord: string;
  voicing?: SlotVoicing;
  from?: number;
}

/** A bar already published, as the band was written to play it: what a cadence coming round again is recognised by (increment 3). */
export interface PastBar {
  bar: number;
  slots: SlotSpan[];
  next: string | null;
}

/**
 * A change to the written harmony that a role proposes (increment 3): the
 * written chord coloured with a b9 ("colour"), a dominant a tritone away
 * ("tritone"), or the written chord with the compers on its guide tones alone
 * ("guide": what the band does when it can't take the player's substitute).
 */
export interface HarmonyChoice {
  /** The slot of the bar's written chords it concerns. */
  slot: number;
  kind: "colour" | "tritone" | "guide";
  /** What the slot is performed as (the written chord, for "guide"). */
  chord: string;
  reason: string;
  evidence: string[];
}

/** One player note as the policies hear it (increment 2). Beats count from the start of bar 0. */
export interface Observation {
  id: string;
  /** When it was played, and when it became available to the band. */
  onset: number;
  available: number;
  note: number;
  vel: number;
  dur: number;
}

/**
 * Where the policies get the player's notes from. Reading never takes anything
 * away: the conductor's own reading of the same notes is unaffected.
 */
export interface Hearing {
  /** The notes available by `cutoff` (beats from the start of bar 0), none older than `since`; a held note is cut at the cutoff. */
  observe(cutoff: number, since?: number): Observation[];
}

/** The tempo the player is taken to play at when the draft doesn't say. */
const DEFAULT_HEARD_BPM = 120;

/** How many bars of the player's playing a snapshot carries: what a role could notice repeating. */
export const HISTORY_BARS = 12;
/** Version 3 looks further back, to the cadence's earlier passes: bars of the player's playing and of the band's own harmony. */
export const HARMONY_BARS = 64;

/** A break the player cued, which holds the drums and percussion out or alone. */
export type BreakCue = "drums_break" | "drums_only";

/** Observation snapshot: everything every role may know about the target bar. Immutable, all the way down. */
export interface Snapshot {
  readonly bar: number;
  readonly revision: number;
  readonly kind: BarKind;
  readonly section: string;
  readonly bpb: number;
  readonly genre: string;
  readonly level: number;
  readonly feel: Feel;
  readonly barInPhrase: number;
  readonly phraseBars: number;
  readonly lastBarOfSection: boolean;
  /** The bar's chords as written (the reference): what a policy proposes changes to. The performed slots are the plan's. */
  readonly slots: readonly SlotSpan[];
  readonly referenceSlots: readonly SlotSpan[];
  /** The chord the next bar starts on (the tonic on an ending bar), null at the end of the form. */
  readonly next: string | null;
  /** Stingers the arrangement set for this bar (a fill, a crash, a riser) and whether the final hit lands after it. */
  readonly stingers: readonly Stinger[];
  readonly ending: boolean;
  /**
   * Roles playing the bar, and those whose attacks count as heard: the roles
   * the player has silenced on Stage (muted, or left out by a solo) still
   * play, so unmuting them picks the groove up where it is, but nobody leaves
   * them room, takes the foreground from what they play or lines up with them.
   */
  readonly active: readonly Part[];
  readonly heard: readonly Part[];
  /** The role taking a band turn while trading, if any; whether trading is on at all. */
  readonly trade: Part | null;
  readonly trading: boolean;
  /** A break the player cued for this bar. */
  readonly cue: BreakCue | null;
  /** The bar before this one, as it sounded: each role's notes on the straight grid, empty before the first bar. */
  readonly recent: Readonly<Partial<Record<Part, readonly NoteEvent[]>>>;
  /** The beat the player's input is read up to, and what the player played by then (increment 2). */
  readonly cutoff?: number;
  readonly observations: readonly Observation[];
  /** The tempo the player's notes were played at, in beats per minute: what turns a strum's milliseconds into beats. */
  readonly bpm: number;
  /** A foreground reply already sounded in this phrase (increment 2). */
  readonly answered: boolean;
  /** Version 3: the roles may change the written harmony. */
  readonly harmony: boolean;
  /** Follow Me: the follower owns the harmony, and the roles play within the chords it accepted. */
  readonly live: boolean;
  /** The substitutions in force: what the player allows and the genre permits. Empty keeps every written root. */
  readonly substitutions: readonly Substitution[];
  /** The bars this one's cadence could have come round in before (version 3), oldest first. */
  readonly past: readonly PastBar[];
  /** Version 4: keys and guitar share the comping slots, and the guitar and the pad take part in the harmony like the keys. */
  readonly comping: boolean;
}

/** What one role wants to do with the bar. */
export interface RoleIntention {
  role: Part;
  bar: number;
  revision: number;
  /**
   * The preferred action, and a supporting alternative: what the role does
   * when a shared choice goes to someone else (a catch that isn't granted
   * falls back to it; a clear is taken when another role has the opening).
   */
  action: RoleAction;
  alternative?: RoleAction;
  /**
   * More supporting actions the role takes when the plan calls for them
   * (version 4), in the order it prefers them. A role that can be called on
   * for more than one (a comper clears a window and yields a slot) lists them
   * here; `alternative` stays its first.
   */
  alternatives?: RoleAction[];
  /** Planned attacks (beats in the bar), comping slots, a register, a foreground reply window and a planned fill or break. */
  attacks?: number[];
  register?: [number, number];
  /** A claim on the foreground: the stretch of the bar, and how many times the player's invitation has come round. */
  reply?: { from: number; to: number; recurring?: number };
  planned?: "fill" | "break";
  /** Changes to the written harmony this role proposes (version 3). The coordinator settles them: the band plays one set of chords. */
  harmony?: HarmonyChoice[];
  /** Observation ids behind the choice, and a short reason. */
  evidence?: string[];
  reason?: string;
}

/** The ensemble plan: the one set of choices every role plays. Parameters of a role's action live here. */
export interface EnsemblePlan {
  /** `bar.revision`. */
  id: string;
  bar: number;
  revision: number;
  /** The performed slots: the written ones, unless the band agreed on something else (increment 3). */
  slots: SlotSpan[];
  active: Part[];
  heard: Part[];
  /** The accepted action of each active role. */
  actions: Partial<Record<Part, RoleAction>>;
  /** The written slots, when the performed ones differ (increment 3). */
  reference?: SlotSpan[];
  /** What the band changed in the harmony and the observations behind each change (increment 3). */
  harmony?: { slot: number; kind: HarmonyChoice["kind"]; evidence: string[] }[];
  /** The foreground window reserved for one role: the others leave it open (increment 2). */
  reply?: { role: Part; from: number; to: number };
  /** The kick accents the drummer settled on, in beats, for the bass to land on (increment 2). */
  kick?: number[];
  /** The accents the kit plays, in beats (version 4): what the percussion leaves out. */
  accents?: number[];
  /** The stretch of the bar the drummer fills, as the drums were realized (version 4). */
  fill?: { from: number; to: number };
  /** The slots keys and guitar both attacked, who owns each and who gave it up (version 4). */
  comping?: CompingSlot[];
  /** The register the player is playing in, which the pad releases early to clear (version 4). */
  playerRegister?: [number, number];
  /** Why the bar sounds as it does, when a shared choice is audible: one short line for Stage. */
  reason?: string;
  /** Observation ids behind the shared choice. */
  evidence?: string[];
}

/** What a role is told to do: its accepted action, and the plan whose parameters (windows, accents, owners) it plays to. */
export interface RoleDirective {
  action?: RoleAction;
  plan?: EnsemblePlan;
}

/**
 * The player evidence a bar was prepared from, kept small: how much there was,
 * a hash of all of it (so two runs can say whether they heard the same player)
 * and the ids that arrived since the bar before, which is what a reader of the
 * session needs to see what the band had heard by then.
 */
export interface EvidenceRef {
  count: number;
  hash: string;
  fresh: string[];
}

/** What a published bar leaves behind. */
export interface CommitRecord {
  planId: string;
  bar: number;
  /** The plan the roles played. */
  plan: EnsemblePlan;
  /** The action each role actually played: its accepted one, "keep" from its fallback groove, or "silent" when even that failed. */
  played: Partial<Record<Part, PlayedAction>>;
  /** Why a role played its fallback groove: a stable code, and the detail comparisons ignore. */
  fallbacks?: Partial<Record<Part, FallbackCode>>;
  fallbackDetail?: Partial<Record<Part, string>>;
  /** The memory each playing role committed. */
  memory: Memories;
  /** The input cutoff the bar was prepared from (increment 2). */
  cutoff?: number;
  /** The evidence the roles could hear by the cutoff (increment 3c); missing when the bar was prepared with no input to read. */
  evidence?: EvidenceRef;
  /** A b9 the bar left sounding for the next bar's tonic to lead down from (version 3); kept so a replay carries it on. */
  resolving?: Resolving;
  /** Straight-grid notes from external/non-deterministic realizers (e.g. neural musicians), kept so exact replay reproduces them offline. */
  notes?: Partial<Record<Part, NoteEvent[]>>;
  /** The bar's output hash, the one in the session file. */
  hash: string;
  /** A hash of the plan, so a musical difference between two runs can be pinned to one bar even when the notes happen to agree. */
  planHash: string;
}

/** A role's policy: a pure function of the shared snapshot and the role's own committed memory. */
export type Policy = (snapshot: Snapshot, memory: RoleMemory) => RoleIntention | null;
export type Policies = Partial<Record<Part, Policy>>;

/**
 * Custom realizer for one role (e.g. a neural musician, ADR-0027). Pure during
 * drafting: returns realized notes and next memory, or null to fall back
 * transparently to `realizeRole`. Set `recorded: true` on the returned result
 * when the notes are non-deterministic so the commit record preserves them.
 */
export type RoleRealizer = (ctx: BarContext, memory: RoleMemory, directive: RoleDirective) => Realized | null;
export type Realizers = Partial<Record<Part, RoleRealizer>>;

/** What `recorded` realizers played in a bar while the policies were off, with the memory each role had after it: what a commit record keeps while they're on. */
export type ExternalNotes = Partial<Record<Part, { notes: NoteEvent[]; memory: RoleMemory }>>;

/** Keep the groove: the pass-through every role starts with. */
export const passThrough =
  (role: Part): Policy =>
  (s) => ({ role, bar: s.bar, revision: s.revision, action: "keep" });

/** What the policies were asked, and what they answered. */
export interface Proposal {
  intentions: Partial<Record<Part, RoleIntention>>;
  fallbacks: Partial<Record<Part, FallbackCode>>;
  detail: Partial<Record<Part, string>>;
}

/** A prepared bar. Nothing in it has been stored; commit() does that. */
export interface Draft {
  plan: EnsemblePlan;
  /** Notes on the straight grid, by role. Every active role has an entry. */
  events: Partial<Record<Part, NoteEvent[]>>;
  /** The memory each role will have once the bar has sounded. */
  nextMemory: Memories;
  played: Partial<Record<Part, PlayedAction>>;
  fallbacks: Partial<Record<Part, FallbackCode>>;
  detail: Partial<Record<Part, string>>;
  cutoff?: number;
  /** What the roles could hear of the player by the cutoff; reduced to a reference when the bar is published. */
  observations?: readonly Observation[];
  /** Version 3: this bar as written, for the cadences that come round later, and the b9 the next bar's chord is to be led down from. */
  past?: PastBar;
  resolving?: Resolving | null;
  /** Straight-grid notes from external/non-deterministic realizers, saved into the commit record on publish. */
  recorded?: Partial<Record<Part, NoteEvent[]>>;
}

/** What the coordinator is given besides the bar's context. */
export interface DraftInput {
  trade?: Part | null;
  revision?: number;
  trading?: boolean;
  cue?: BreakCue | null;
  /** The beat the player's input is read up to, and the notes available by then (increment 2). */
  cutoff?: number;
  observations?: readonly Observation[];
  /** The tempo of the bar the player is heard in (120 when not given). */
  bpm?: number;
  /** Version 3: the roles may change the written harmony; Follow Me's follower owns it; the player allows chord substitutions. */
  harmony?: boolean;
  live?: boolean;
  allowSubstitutions?: boolean;
  /** Version 4: the comping slots are shared and the guitar and pad vote on the harmony. */
  comping?: boolean;
  /** Roles the player has silenced on Stage: they play, but the others don't count them as heard. */
  silenced?: readonly Part[];
  /** Intentions to settle in place of asking the policies: a draft delivered late or for another bar (tests, a later provider). */
  intentions?: Partial<Record<Part, RoleIntention | null>>;
}

/** The roles that sound the chords' pitches: a change of root is theirs together. From version 4 the guitar and the pad play them too. */
const PITCHED: readonly Part[] = ["bass", "chords"];
const PITCHED_COMPING: readonly Part[] = ["bass", "chords", "guitar", "pad"];

/** Actions a role takes because of what the plan settled for someone else, not on its own account. */
const SUPPORTING: readonly RoleAction[] = ["clear", "align", "yield", "sustain", "release", "thin"];

/** Hits this loud are accents: what the kit plays on and the percussion leaves out. */
export const ACCENT_VEL = 100;
/** The drums that accent: the kit's hits apart from its cymbals' keeping of time. */
const ACCENTING = new Set<number>([DRUM.kick, DRUM.snare, DRUM.clap, DRUM.tomHi, DRUM.tomMid, DRUM.tomLo, DRUM.crash]);

/** How many times the player's invitation has to have come round before a role may claim the foreground for it. */
export const MIN_RECURRING = 2;

const EPS = 1e-6;
const ROLE_LABEL: Record<Part, string> = { drums: "Drums", bass: "Bass", chords: "Keys", guitar: "Guitar", pad: "Pad", percussion: "Percussion" };
const BEAT_WORD = ["one", "two", "three", "four", "five", "six", "seven", "eight"];
const beatWord = (beat: number) => BEAT_WORD[Math.floor(beat + 1e-6)] ?? String(Math.floor(beat) + 1);

/** The kick the drummer plays: where the bass can land with it. */
const kicksOf = (events: readonly NoteEvent[]): number[] => [...new Set(events.filter((e) => e.note === DRUM.kick && e.start >= 0).map((e) => e.start))].sort((a, b) => a - b);

/** The beats the kit accents: where its kick, snare, toms or crash play hard. */
const accentsOf = (events: readonly NoteEvent[]): number[] => [...new Set(events.filter((e) => ACCENTING.has(e.note) && e.vel >= ACCENT_VEL && e.start >= 0).map((e) => e.start))].sort((a, b) => a - b);

const validRegister = (r: unknown): r is [number, number] => Array.isArray(r) && r.length === 2 && r.every((n) => Number.isFinite(n)) && r[0] <= r[1];

/** The roles that clear a reserved window from version 4: every one that comps. */
const CLEARERS: readonly Part[] = ["chords", "guitar", "pad"];
/** A note that rings this far, in beats, into a window is a mute's tick, not a note left sounding in it. */
const RING_SLACK = 0.1;

/**
 * One short line for an audible shared choice, or nothing: routine comping
 * needs no announcement. Before version 4 it names the roles whose bar was
 * changed to leave the beat open. From version 4 a beat is only said to be
 * left open when every role that comps in the lineup has nothing sounding in
 * it, which is read off the notes themselves, whatever the roles' actions say.
 * A role the player can't hear (silenced on Stage) is never named: what it did
 * with the beat isn't something the player was given.
 */
export function reasonFor(plan: EnsemblePlan, events: Partial<Record<Part, readonly NoteEvent[]>>, played: Partial<Record<Part, PlayedAction>>, comping: boolean): string | null {
  const r = plan.reply;
  if (!r || played[r.role] !== "catch") return null;
  const beat = beatWord(r.from);
  if (!comping) {
    const left = PARTS.filter((p) => p !== r.role && played[p] === "clear" && plan.heard.includes(p)).map((p) => ROLE_LABEL[p]);
    if (left.length) return `${left.join(" and ")} left beat ${beat} to the ${ROLE_LABEL[r.role].toLowerCase()}`;
    return `${ROLE_LABEL[r.role]} caught beat ${beat}`;
  }
  const compers = CLEARERS.filter((p) => p !== r.role && plan.heard.includes(p));
  const open = (p: Part) => !(events[p] ?? []).some((e) => e.start < r.to - EPS && e.start + e.dur > r.from + RING_SLACK);
  if (compers.length && compers.every(open)) return `${nameRoles(compers)} left beat ${beat} to the ${ROLE_LABEL[r.role].toLowerCase()}`;
  return `${ROLE_LABEL[r.role]} caught beat ${beat}`;
}

/** The roles in a fixed order, so settling and realizing never depend on the order the roles were asked in. */
const inOrder = (parts: readonly Part[]): Part[] => PARTS.filter((p) => parts.includes(p));
const sortedByParts = <T>(rec: Partial<Record<Part, T>>): Partial<Record<Part, T>> => {
  const out: Partial<Record<Part, T>> = {};
  for (const p of PARTS) if (rec[p] !== undefined) out[p] = rec[p];
  return out;
};
const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Freeze a value and everything inside it. Plain data only: arrays and objects. */
export function deepFreeze<T>(x: T): T {
  if (x && typeof x === "object" && !Object.isFrozen(x)) {
    for (const v of Object.values(x as object)) deepFreeze(v);
    Object.freeze(x);
  }
  return x;
}

/** A frozen copy: what committed memory and snapshots hold, so no policy can change another's, or its own, history. */
function frozenCopy<T>(x: T): T {
  if (Array.isArray(x)) return deepFreeze(x.map(frozenCopy)) as T;
  if (x && typeof x === "object") return deepFreeze(Object.fromEntries(Object.entries(x).map(([k, v]) => [k, frozenCopy(v)]))) as T;
  return x;
}

const validWindow = (r: RoleIntention["reply"], bpb: number): boolean => !!r && Number.isFinite(r.from) && Number.isFinite(r.to) && r.from >= 0 && r.from < r.to && r.to <= bpb;

/** Why an intention can't be used, or null. */
function unusable(role: Part, snap: Snapshot, got: RoleIntention | null | undefined): FallbackCode | null {
  if (!got) return "no_intention";
  if (got.role !== role || got.bar !== snap.bar || got.revision !== snap.revision) return "stale";
  const can = (a: unknown) => (ACTIONS_OF[role] as readonly unknown[]).includes(a);
  if (!can(got.action) || (got.alternative !== undefined && !can(got.alternative)) || (got.alternatives !== undefined && !(Array.isArray(got.alternatives) && got.alternatives.every(can)))) return "invalid_action";
  // A catch is a claim on the foreground and needs a stretch of the bar to play in.
  if ((got.action === "catch" || got.alternative === "catch") && !validWindow(got.reply, snap.bpb)) return "invalid_action";
  return null;
}

export class Ensemble {
  /** Each role's committed memory. Only commit() writes it. */
  memory: Memories = {};
  readonly policies: Policies;
  readonly realizers: Realizers;
  /** The last bar published: a draft for it or an earlier bar, delivered late or twice, is not stored again. */
  private committedBar = -Infinity;
  /** The last published bar as it sounded, which the next snapshot offers. */
  private sounded: Partial<Record<Part, readonly NoteEvent[]>> = {};
  /** The bars published as written (version 3), and the b9 the next bar's chord is to lead down from. */
  private past: PastBar[] = [];
  private resolving: Resolving | null = null;
  /** The ids of the evidence the last published bar was prepared from, to tell a bar's new arrivals from what it already had. */
  private evidenceIds = new Set<string>();
  /** Told about a role that played nothing at all because even its groove failed. */
  private warn: (message: string) => void;

  constructor(opts: { policies?: Policies; realizers?: Realizers; memory?: Memories; warn?: (message: string) => void } = {}) {
    this.policies = { ...opts.policies };
    this.realizers = { ...opts.realizers };
    this.warn = opts.warn ?? ((m) => console.warn(m));
    this.adopt(opts.memory ?? {});
  }

  /** Start from memory another source kept (the v0.7 generator's, when the musicians come on mid-song). */
  adopt(memory: Memories): void {
    this.memory = {};
    this.sounded = {};
    this.past = [];
    this.resolving = null;
    this.evidenceIds = new Set();
    for (const p of PARTS) if (memory[p]) this.memory[p] = frozenCopy(memory[p]!);
  }

  /** Replace the policies roles are asked (a different policy version); memory stays. */
  use(policies: Policies): void {
    for (const p of PARTS) delete this.policies[p];
    Object.assign(this.policies, policies);
  }

  /** The memory a role starts the bar from. */
  private memoryOf(part: Part): RoleMemory {
    return this.memory[part] ?? frozenCopy(initialMemory(part));
  }

  /**
   * The player's notes a snapshot may carry: those available by the cutoff,
   * cut where it falls. The coordinator enforces the cutoff itself, so whoever
   * delivers observations (the tracker, a test, a later recording) can't let
   * a note's future end, or a late arrival, count as evidence before its time.
   */
  private heardBy(input: DraftInput): Observation[] {
    const cutoff = input.cutoff ?? Infinity;
    return (input.observations ?? [])
      .filter((o) => o.onset <= cutoff && o.available <= cutoff)
      .map((o) => ({ ...o, dur: Math.max(0, Math.min(o.dur, cutoff - o.onset)) }))
      .sort((a, b) => a.onset - b.onset || a.note - b.note);
  }

  /** Step 1: what every role may know about the bar. */
  snapshot(ctx: BarContext, input: DraftInput = {}): Snapshot {
    const slot = (s: { start: number; dur: number; chord: { symbol: string } }): SlotSpan => ({ start: s.start, dur: s.dur, chord: s.chord.symbol });
    const active = inOrder(ctx.parts);
    const phraseStart = ctx.bar - ctx.barInPhrase;
    const answered = PARTS.some((p) => (this.memory[p]?.repliedAt ?? -Infinity) >= phraseStart);
    return deepFreeze({
      bar: ctx.bar, revision: input.revision ?? 0, kind: ctx.kind, section: ctx.section, bpb: ctx.bpb, genre: ctx.genre.id, level: ctx.level, feel: ctx.feel,
      barInPhrase: ctx.barInPhrase, phraseBars: ctx.phraseBars, lastBarOfSection: ctx.lastBarOfSection,
      slots: ctx.slots.map(slot), referenceSlots: ctx.slots.map(slot), next: ctx.next?.symbol ?? null,
      stingers: [...ctx.stingers], ending: !!ctx.ending, active, heard: active.filter((p) => !input.silenced?.includes(p)), trade: input.trade ?? null, trading: !!input.trading, cue: input.cue ?? null,
      recent: frozenCopy(this.sounded), ...(input.cutoff !== undefined ? { cutoff: input.cutoff } : {}),
      observations: this.heardBy(input), bpm: input.bpm ?? DEFAULT_HEARD_BPM, answered,
      harmony: !!input.harmony, live: !!input.live,
      substitutions: input.allowSubstitutions ? [...(ctx.genre.musicians?.substitutions ?? [])] : [],
      past: input.harmony ? [...this.past] : [],
      comping: !!input.comping,
    }) as Snapshot;
  }

  /**
   * Step 2: ask each role for its intention, in the order given (any order
   * gives the same plan). `given` stands in for the policies: intentions that
   * arrived another way, checked like any other.
   */
  propose(snap: Snapshot, opts: { order?: readonly Part[]; given?: DraftInput["intentions"] } = {}): Proposal {
    const intentions: Proposal["intentions"] = {};
    const fallbacks: Proposal["fallbacks"] = {};
    const detail: Proposal["detail"] = {};
    for (const role of opts.order ?? snap.active) {
      let got: RoleIntention | null | undefined;
      try {
        got = opts.given ? opts.given[role] : (this.policies[role] ?? passThrough(role))(snap, this.memoryOf(role));
      } catch (e) {
        fallbacks[role] = "policy_failed";
        detail[role] = why(e);
        continue;
      }
      const bad = unusable(role, snap, got);
      if (bad) fallbacks[role] = bad;
      else intentions[role] = got!;
    }
    return { intentions, fallbacks, detail };
  }

  /**
   * Steps 3 and 4: settle the intentions into one plan and realize every
   * active role from it. Changes nothing stored. A role with no usable
   * intention, or whose realization fails, plays its groove through the same
   * plan, so it can't sound into a slot the plan reserved for another role.
   */
  settle(ctx: BarContext, snap: Snapshot, proposal: Proposal): Draft {
    const harmony = snap.harmony && snap.kind === "play" ? settleHarmony(snap, proposal.intentions, this.resolving) : null;
    const draft = this.realize(ctx, snap, proposal, harmony);
    // A root change is the whole band's or nobody's: if a pitched role couldn't play it, the band plays the written chords.
    const pitched = snap.comping ? PITCHED_COMPING : PITCHED;
    if (harmony?.rootChange && pitched.some((r) => draft.plan.active.includes(r) && draft.fallbacks[r])) return this.realize(ctx, snap, proposal, settleHarmony(snap, proposal.intentions, this.resolving, { rootChange: false }));
    return draft;
  }

  /** Steps 3 and 4 for the harmony settled: the plan, and every active role realized from it. */
  private realize(ctx: BarContext, snap: Snapshot, proposal: Proposal, harmony: HarmonyDecision | null): Draft {
    const { intentions } = proposal;
    const fallbacks = { ...proposal.fallbacks };
    const detail = { ...proposal.detail };
    const active = [...snap.active];
    // 2. Harmony (version 3): the reference slots stand unless the roles that sound them agree on a change. Each role plays
    //    the performed chords; the written ones stay in the plan for whoever wants to compare.
    const harmonic = harmony ? performedContext(ctx, harmony.slots) : ctx;
    const performed: BarContext = snap.comping ? { ...harmonic, comping: true } : harmonic;
    const plan: EnsemblePlan = { id: `${ctx.bar}.${snap.revision}`, bar: ctx.bar, revision: snap.revision, slots: (harmony?.slots ?? snap.slots).map((s) => ({ ...s })), active, heard: [...snap.heard], actions: {} };
    if (harmony?.differs) plan.reference = snap.referenceSlots.map((s) => ({ ...s }));
    if (harmony?.changes.length) plan.harmony = harmony.changes.map((c) => ({ ...c, evidence: [...c.evidence] }));

    // 1. Player controls, permitted and heard layers, trade ownership: whether this bar has room for anyone to take the
    //    foreground at all. A break, a trade, the count-in and the final hit belong to the arrangement and the player.
    const open = snap.kind === "play" && !snap.trading && snap.trade === null && snap.cue === null;
    // 3. Kick and bass accents, and the drummer's declared fills and breaks. The kick the drummer plays (and, from version 4,
    //    its accents and the stretch it fills) is agreed as the drums are realized, below, for the roles that read it. A
    //    declared fill, or a stinger's fill or riser, is the drummer's answer for the bar: nobody else claims the foreground
    //    against it.
    const fillDeclared = snap.stingers.includes("fill") || snap.stingers.includes("riser") || intentions.drums?.planned !== undefined;
    // 5. Foreground space: at most one short answer per phrase.
    const winner = open && !fillDeclared && !snap.answered ? this.foreground(ctx, snap, intentions) : null;
    if (winner) {
      plan.reply = { role: winner.role, from: winner.from, to: winner.to };
      if (intentions[winner.role]?.evidence) plan.evidence = [...intentions[winner.role]!.evidence!];
    }
    // The register the player is in, when a role asked to clear it (version 4: the pad).
    if (snap.comping) for (const role of active) if (!plan.playerRegister && validRegister(intentions[role]?.register)) plan.playerRegister = [...intentions[role]!.register!] as [number, number];

    // The drummer is realized first, whoever has the foreground: the kick, the accents and the fill it plays are agreed
    // before any role that reads them. The one who has the foreground comes next: if it can't play what it claimed,
    // nobody leaves the space for it.
    const owner = plan.reply?.role;
    const order = [...active.filter((r) => r === "drums"), ...active.filter((r) => r === owner && r !== "drums"), ...active.filter((r) => r !== "drums" && r !== owner)];

    const events: Draft["events"] = {};
    const nextMemory: Memories = {};
    const played: Draft["played"] = {};
    const recorded: Partial<Record<Part, NoteEvent[]>> = {};
    for (const role of order) {
      // What a role plays is settled just before it plays, from the plan as it stands: what the roles realized before it agreed.
      plan.actions[role] = this.accepted(ctx, plan, role, intentions[role]);
      const memory = this.memoryOf(role);
      const custom = this.realizers[role];
      let got: Realized | null = null;
      if (!fallbacks[role]) {
        try {
          const directive: RoleDirective = { action: plan.actions[role]!, plan };
          got = (custom && custom(performed, memory, directive)) ?? realizeRole(role, performed, memory, directive);
        } catch (e) {
          fallbacks[role] = "realization_failed";
          detail[role] = why(e);
        }
      }
      if (got) played[role] = got.played ?? plan.actions[role];
      else {
        try {
          got = realizeRole(role, performed, memory, { action: "keep", plan });
          played[role] = got.played ?? "keep";
        } catch (e) {
          // Even the groove failed: this role is silent for the bar and remembers nothing new.
          fallbacks[role] ??= "realization_failed";
          detail[role] = `${detail[role] ? `${detail[role]}; ` : ""}fallback failed: ${why(e)}`;
          this.warn(`musicians: ${role} played nothing in bar ${ctx.bar}: ${detail[role]}`);
          got = { events: [], nextMemory: memory };
          played[role] = "silent";
        }
      }
      events[role] = got.events;
      nextMemory[role] = got.nextMemory;
      if (got.recorded) recorded[role] = got.events.map((e) => ({ ...e }));
      // The one with the foreground fell back, or played something other than what it claimed: the others take the space back.
      if (plan.reply?.role === role && (fallbacks[role] || played[role] !== plan.actions[role])) {
        delete plan.reply;
        delete plan.evidence;
        plan.actions[role] = "keep";
      }
      if (role === "drums" && played[role] !== "silent") {
        plan.kick = kicksOf(got.events);
        if (snap.comping) {
          plan.accents = accentsOf(got.events);
          if (got.fill) plan.fill = { ...got.fill };
        }
      }
      if (played[role] === "catch") nextMemory[role] = { ...got.nextMemory, repliedAt: ctx.bar };
    }

    // 4. Comping slots (version 4): where keys and guitar both attacked a slot with the same weight, the genre's order says
    //    who owns it, and the other plays its supporting rhythm there. The slots are read off the notes the two realized,
    //    so what a role yields to is always an attack that sounds.
    //    Nobody yields to a role that isn't heard: a muted one has no attacks the other could leave room for.
    if (snap.comping && snap.heard.includes("chords") && snap.heard.includes("guitar") && played.chords && played.guitar && played.chords !== "silent" && played.guitar !== "silent") {
      const slots = settleComping(ctx.genre.musicians?.comping, events.chords!, events.guitar!, ctx.bpb);
      if (slots.length) {
        plan.comping = slots;
        for (const role of ["chords", "guitar"] as const) {
          if (!slots.some((c) => c.yielded === role)) continue;
          try {
            const custom = this.realizers[role];
            const directive: RoleDirective = { action: plan.actions[role]!, plan };
            const got = (custom && custom(performed, this.memoryOf(role), directive)) ?? realizeRole(role, performed, this.memoryOf(role), directive);
            events[role] = got.events;
            if (got.recorded) recorded[role] = got.events.map((e) => ({ ...e }));
            else delete recorded[role];
            if (got.played) (played[role] = got.played), (plan.actions[role] = got.played);
          } catch {
            // It couldn't play its supporting rhythm: it keeps the bar it had, and the slots it was to give up are no one's.
            plan.comping = plan.comping.filter((c) => c.yielded !== role);
          }
        }
        if (!plan.comping.length) delete plan.comping;
      }
    }
    const actions: EnsemblePlan["actions"] = {};
    for (const p of PARTS) if (plan.actions[p] !== undefined) actions[p] = plan.actions[p];
    plan.actions = actions;
    const reason = [harmony?.reason, reasonFor(plan, events, played, snap.comping)].filter(Boolean).join("; ");
    if (reason) plan.reason = reason;
    if (!plan.kick?.length) delete plan.kick;
    if (!plan.accents?.length) delete plan.accents;
    deepFreeze(plan);
    const bare = (s: SlotSpan): SlotSpan => ({ start: s.start, dur: s.dur, chord: s.chord });
    return {
      plan, events: sortedByParts(events), nextMemory: sortedByParts(nextMemory), played: sortedByParts(played), fallbacks: sortedByParts(fallbacks), detail: sortedByParts(detail),
      ...(snap.cutoff !== undefined ? { cutoff: snap.cutoff, observations: snap.observations } : {}),
      ...(snap.harmony && ctx.kind !== "count_in" ? { past: { bar: ctx.bar, slots: snap.referenceSlots.map(bare), next: snap.next }, resolving: harmony?.resolving ?? null } : {}),
      ...(Object.keys(recorded).length ? { recorded: sortedByParts(recorded) } : {}),
    };
  }

  /** The foreground claim that wins, if any is eligible: the genre's preference, then who has waited longest, then a seeded draw. */
  private foreground(ctx: BarContext, snap: Snapshot, intentions: Proposal["intentions"]): { role: Part; from: number; to: number } | null {
    const prefer = ctx.genre.musicians?.answers ?? [];
    const claims = snap.active.filter((role) => {
      const i = intentions[role];
      const r = i?.reply;
      return !!i && !!r && i.action !== "rest" && snap.heard.includes(role) && (r.recurring ?? 0) >= MIN_RECURRING && validWindow(r, snap.bpb);
    });
    if (!claims.length) return null;
    const rank = (role: Part) => {
      const at = prefer.indexOf(role);
      const since = snap.bar - (this.memory[role]?.repliedAt ?? -Infinity);
      return { tier: at < 0 ? prefer.length : at, since, draw: rngFor(ctx.seed, "answer", snap.bar, role)() };
    };
    const ranked = claims.map((role) => ({ role, ...rank(role) })).sort((a, b) => a.tier - b.tier || b.since - a.since || a.draw - b.draw || PARTS.indexOf(a.role) - PARTS.indexOf(b.role));
    const { role } = ranked[0];
    const r = intentions[role]!.reply!;
    return { role, from: r.from, to: r.to };
  }

  /**
   * The action a role plays, from its intention and what the plan settled. A
   * role that asked to catch plays its alternative if someone else has the
   * foreground; a role whose alternative supports the plan (clear the stretch
   * another role has, lock to the kick) takes it when the plan calls for it.
   */
  private accepted(ctx: BarContext, plan: EnsemblePlan, role: Part, intention: RoleIntention | undefined): RoleAction {
    if (!intention) return "keep";
    const applicable = (a: RoleAction): boolean => {
      switch (a) {
        case "keep":
          return true;
        // A rest is the role's own call but only on an ordinary bar: the count-in and the final hit belong to the
        // arrangement, and so do the stingers (a fill or a crash on the drums).
        case "rest":
          return ctx.kind === "play" && !(role === "drums" && ctx.stingers.length > 0);
        case "catch":
          return plan.reply?.role === role;
        case "clear":
          return !!plan.reply && plan.reply.role !== role;
        case "align":
          return plan.heard.includes("drums") && plan.actions.drums !== "rest";
        // Which slots a comper gives up is read off the notes both played, after they have: it is set then, not asked for here.
        case "yield":
          return false;
        case "sustain":
          return true;
        case "release":
          return !!plan.playerRegister;
        // The percussion leaves out what the kit has: only once the kit has agreed what it plays.
        case "thin":
          return plan.heard.includes("drums") && plan.actions.drums !== "rest" && (!!plan.accents?.length || !!plan.fill || plan.reply?.role === "drums");
      }
    };
    const { action, alternative } = intention;
    if (action === "rest" && applicable("rest")) return "rest";
    const supporting = [alternative, ...(intention.alternatives ?? [])].filter((a): a is RoleAction => !!a && SUPPORTING.includes(a));
    const support = supporting.find(applicable);
    if (support) return support;
    if (applicable(action)) return action;
    return alternative && applicable(alternative) ? alternative : "keep";
  }

  /**
   * Prepare bar `ctx.bar` for the roles in `ctx.parts`. Changes nothing: call
   * it again for the same bar and it plays the same notes. Every role gets
   * notes; one whose policy is missing, throws or answers for another bar
   * plays a seeded groove from its committed memory instead.
   */
  draft(ctx: BarContext, input: DraftInput = {}): Draft {
    const snap = this.snapshot(ctx, input);
    return this.settle(ctx, snap, this.propose(snap, { order: ctx.parts, given: input.intentions }));
  }

  /**
   * Prepare bar `ctx.bar` from the record of a bar that was played, in place of
   * asking the policies: every role is realized from the plan the record
   * settled and the action it says the role played. What a role plays is a pure
   * function of those, its committed memory and the bar, so this is the bar that
   * sounded, whatever the policies would say now. A role the record says played
   * nothing plays nothing and remembers nothing new. Null when the record
   * isn't this bar's (another lineup, another bar), a role can't be realized
   * from it, or the action it names for a role isn't what that role plays from
   * it: the caller asks the policies instead.
   */
  replay(ctx: BarContext, record: CommitRecord, input: DraftInput = {}): Draft | null {
    // A record is data from a file: one that is cut short or damaged inside (no slots, a chord that isn't one) is no more this bar's than
    // another lineup's, and the caller asks the policies, however far into the record it got before finding out.
    try {
      return this.replayFrom(ctx, record, input);
    } catch {
      return null;
    }
  }

  private replayFrom(ctx: BarContext, record: CommitRecord, input: DraftInput): Draft | null {
    const active = inOrder(ctx.parts);
    const plan = deepFreeze(JSON.parse(JSON.stringify(record.plan)) as EnsemblePlan);
    if (record.bar !== ctx.bar || plan.bar !== ctx.bar || plan.active.length !== active.length || !active.every((p, i) => p === plan.active[i] && record.played[p] !== undefined)) return null;
    const harmonic = input.harmony && ctx.kind === "play" ? performedContext(ctx, plan.slots) : ctx;
    const performed: BarContext = input.comping ? { ...harmonic, comping: true } : harmonic;
    const events: Draft["events"] = {};
    const nextMemory: Memories = {};
    const played: Draft["played"] = {};
    for (const role of active) {
      const action = record.played[role]!;
      const memory = this.memoryOf(role);
      played[role] = action;
      if (action === "silent") {
        events[role] = [];
        nextMemory[role] = memory;
        continue;
      }
      const saved = record.notes?.[role];
      if (saved !== undefined) {
        if (!Array.isArray(saved)) return null;
        events[role] = saved.map((e) => ({ ...e }));
        nextMemory[role] = record.memory[role] ? frozenCopy(record.memory[role]!) : memory;
        continue;
      }
      const got = realizeRole(role, performed, memory, { action, plan });
      // The action in the record is the one the role's realizer reports for the bar, so rebuilding from it gives it back. A record
      // that names an action the role can't have played here (a window cleared that nobody reserved) isn't this bar's.
      if ((got.played ?? action) !== action) return null;
      events[role] = got.events;
      nextMemory[role] = action === "catch" ? { ...got.nextMemory, repliedAt: ctx.bar } : got.nextMemory;
    }
    const bare = (s: { start: number; dur: number; chord: { symbol: string } }): SlotSpan => ({ start: s.start, dur: s.dur, chord: s.chord.symbol });
    return {
      plan, events: sortedByParts(events), nextMemory: sortedByParts(nextMemory), played: sortedByParts(played),
      fallbacks: sortedByParts({ ...record.fallbacks }), detail: sortedByParts({ ...record.fallbackDetail }),
      ...(input.cutoff !== undefined ? { cutoff: input.cutoff, observations: this.heardBy(input) } : {}),
      ...(input.harmony && ctx.kind !== "count_in" ? { past: { bar: ctx.bar, slots: ctx.slots.map(bare), next: ctx.next?.symbol ?? null }, resolving: record.resolving ?? null } : {}),
    };
  }

  /**
   * The drums playing a stinger alone while the layer is out. The arrangement
   * asks for it, not a policy, and drums keep no memory.
   */
  stingersOnly(ctx: BarContext): NoteEvent[] {
    return realizeRole("drums", { ...ctx, parts: ["drums"], stingersOnly: true }).events;
  }

  /**
   * Publish a draft: store each role's memory and return the bar's record.
   * A draft for a bar already published (retried, or delivered late) is
   * ignored and returns null.
   */
  commit(draft: Draft, hash: string): CommitRecord | null {
    const { plan } = draft;
    if (plan.bar <= this.committedBar) return null;
    this.committedBar = plan.bar;
    const memory: Memories = {};
    for (const role of plan.active) {
      this.memory[role] = frozenCopy(draft.nextMemory[role]!);
      memory[role] = this.memory[role];
    }
    this.sounded = frozenCopy(draft.events);
    if (draft.past) this.past = [...this.past, frozenCopy(draft.past)].slice(-HARMONY_BARS);
    this.resolving = draft.resolving ? frozenCopy(draft.resolving) : null;
    let evidence: EvidenceRef | undefined;
    if (draft.observations) {
      const rows = draft.observations.map((o) => `${o.id}:${o.vel}:${o.dur}`);
      const ids = draft.observations.map((o) => o.id);
      evidence = { count: ids.length, hash: dataHash(rows), fresh: ids.filter((id) => !this.evidenceIds.has(id)) };
      this.evidenceIds = new Set(ids);
    }
    return {
      planId: plan.id, bar: plan.bar, plan, played: { ...draft.played }, memory, hash, planHash: dataHash(plan),
      ...(Object.keys(draft.fallbacks).length ? { fallbacks: { ...draft.fallbacks }, fallbackDetail: { ...draft.detail } } : {}),
      ...(draft.cutoff !== undefined ? { cutoff: draft.cutoff } : {}),
      ...(evidence ? { evidence } : {}),
      ...(draft.resolving ? { resolving: { ...draft.resolving } } : {}),
      ...(draft.recorded && Object.keys(draft.recorded).length ? { notes: frozenCopy(draft.recorded) } : {}),
    };
  }
}
