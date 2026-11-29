// Musician policies (v0.7.1, docs/v0.7.1-musician-policies.md). Each role in
// the lineup has a small policy that chooses how that instrument plays one
// bar, and a coordinator that settles what the roles share. The engine stays
// synchronous: the coordinator runs inside Engine.nextBar(), where BarContext
// is assembled, and hands notes back through the same BarPlan path.
//
// One bar goes through four steps:
//   1. snapshot: what every role may know about the bar (immutable);
//   2. intentions: each role's policy reads the snapshot and the memory it
//      last committed, and says what it wants to do;
//   3. plan: the coordinator settles the intentions into one plan;
//   4. realize and publish: each role plays the plan from its committed
//      memory, giving back notes and the memory it will have once they sound.
// Memory is stored only when the bar is published (commit), so a draft can be
// dropped, a fallback prepared or a bar retried without changing the next bar.
//
// Increment 1: every policy is the pass-through (keep the groove), so the band
// plays the same notes as without musicians. Listening comes in later
// increments and fills in the optional fields below.

import type { BarContext, BarKind } from "./engine";
import { initialMemory, realizeRole } from "./groove";
import { PARTS, type Feel, type NoteEvent, type Part } from "./types";

/** The policy version a session records; the engine refuses one it doesn't know. */
export const MUSICIANS_VERSION = 1;

/** What a role does with its bar. Later increments add the listening actions. */
export type RoleAction = "keep" | "rest";

/**
 * What a role carries from one committed bar to the next. Plain data, never
 * changed in place. Ages in musical bars; a fresh session starts empty.
 */
export interface RoleMemory {
  /** Bass: the last note it sounded, which the next line leads on from. */
  last?: number;
  /** Keys, guitar, pad: the last voicing, which the next chord is voice-led from. */
  voicing?: number[] | null;
  /** The bar of the role's last foreground reply (increment 2). */
  repliedAt?: number;
}

export type Memories = Partial<Record<Part, RoleMemory>>;

/** A chord and the beats it sounds for. */
export interface SlotSpan {
  start: number;
  dur: number;
  chord: string;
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

/** Observation snapshot: everything every role may know about the target bar. Immutable. */
export interface Snapshot {
  readonly bar: number;
  readonly revision: number;
  readonly kind: BarKind;
  readonly bpb: number;
  readonly genre: string;
  readonly level: number;
  readonly feel: Feel;
  readonly barInPhrase: number;
  readonly phraseBars: number;
  /** The bar's chords (the performed slots, once musicians can change them). */
  readonly slots: readonly SlotSpan[];
  /** Roles playing the bar, and those whose attacks count as heard (the same until Stage mute is recorded). */
  readonly active: readonly Part[];
  readonly heard: readonly Part[];
  /** The role taking a band turn while trading, if any. */
  readonly trade: Part | null;
  /** The beat the player's input is read up to, and what the player played by then (increment 2). */
  readonly cutoff?: number;
  readonly observations: readonly Observation[];
}

/** What one role wants to do with the bar. */
export interface RoleIntention {
  role: Part;
  bar: number;
  revision: number;
  /** The preferred action, and a supporting alternative if a shared choice goes to someone else (increment 2). */
  action: RoleAction;
  alternative?: RoleAction;
  /** Planned attacks, comping slots, a register, a foreground reply window and a planned fill or break (increments 2 and 3). */
  attacks?: number[];
  register?: [number, number];
  reply?: { from: number; to: number };
  planned?: "fill" | "break";
  /** Observation ids behind the choice, and a short reason. */
  evidence?: string[];
  reason?: string;
}

/** The ensemble plan: the one set of choices every role plays. */
export interface EnsemblePlan {
  /** `bar.revision`. */
  id: string;
  bar: number;
  revision: number;
  slots: SlotSpan[];
  active: Part[];
  heard: Part[];
  /** The accepted action of each active role. */
  actions: Partial<Record<Part, RoleAction>>;
  /** The written slots, when the performed ones differ (increment 3), and the reply window reserved (increment 2). */
  reference?: SlotSpan[];
  reply?: { role: Part; from: number; to: number };
}

/** What a published bar leaves behind. */
export interface CommitRecord {
  planId: string;
  bar: number;
  /** The action each role actually played: its accepted one, or "keep" from its fallback groove. */
  played: Partial<Record<Part, RoleAction>>;
  /** Why a role played its fallback groove. */
  fallbacks?: Partial<Record<Part, string>>;
  /** The memory each playing role committed. */
  memory: Memories;
  /** The bar of each role's latest foreground reply (increment 2). */
  replies?: Partial<Record<Part, number>>;
  /** The bar's output hash, the one in the session file. */
  hash: string;
}

/** A role's policy: a pure function of the shared snapshot and the role's own committed memory. */
export type Policy = (snapshot: Snapshot, memory: RoleMemory) => RoleIntention | null;
export type Policies = Partial<Record<Part, Policy>>;

/** Keep the groove: the pass-through every role starts with. */
export const passThrough =
  (role: Part): Policy =>
  (s) => ({ role, bar: s.bar, revision: s.revision, action: "keep" });

/** A prepared bar. Nothing in it has been stored; commit() does that. */
export interface Draft {
  plan: EnsemblePlan;
  /** Notes on the straight grid, by role. Every active role has an entry. */
  events: Partial<Record<Part, NoteEvent[]>>;
  /** The memory each role will have once the bar has sounded. */
  nextMemory: Memories;
  played: Partial<Record<Part, RoleAction>>;
  fallbacks: Partial<Record<Part, string>>;
}

/** The roles in a fixed order, so settling and realizing never depend on the order the roles were asked in. */
const inOrder = (parts: Part[]): Part[] => PARTS.filter((p) => parts.includes(p));
const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Committed memory is read by every policy: freeze it so none can change another's, or its own, history. */
function frozen(m: RoleMemory): RoleMemory {
  return Object.freeze({ ...m, ...(m.voicing ? { voicing: Object.freeze([...m.voicing]) as number[] } : {}) });
}

export class Ensemble {
  /** Each role's committed memory. Only commit() writes it. */
  memory: Memories = {};
  readonly policies: Policies;
  /** The last bar published: a draft for it or an earlier bar, delivered late or twice, is not stored again. */
  private committedBar = -Infinity;

  constructor(opts: { policies?: Policies; memory?: Memories } = {}) {
    this.policies = { ...opts.policies };
    this.adopt(opts.memory ?? {});
  }

  /** Start from memory another source kept (the v0.7 generator's, when the musicians come on mid-song). */
  adopt(memory: Memories): void {
    this.memory = {};
    for (const p of PARTS) if (memory[p]) this.memory[p] = frozen(memory[p]!);
  }

  /** The memory a role starts the bar from. */
  private memoryOf(part: Part): RoleMemory {
    return this.memory[part] ?? frozen(initialMemory(part));
  }

  private snapshot(ctx: BarContext, active: Part[], trade: Part | null, revision: number): Snapshot {
    const slots = ctx.slots.map((s) => Object.freeze({ start: s.start, dur: s.dur, chord: s.chord.symbol }));
    return Object.freeze({
      bar: ctx.bar, revision, kind: ctx.kind, bpb: ctx.bpb, genre: ctx.genre.id, level: ctx.level, feel: ctx.feel,
      barInPhrase: ctx.barInPhrase, phraseBars: ctx.phraseBars, slots: Object.freeze(slots), active: Object.freeze([...active]),
      heard: Object.freeze([...active]), trade, observations: Object.freeze([]),
    });
  }

  /**
   * Prepare bar `ctx.bar` for the roles in `ctx.parts`. Changes nothing: call
   * it again for the same bar and it plays the same notes. Every role gets
   * notes; one whose policy is missing, throws or answers for another bar
   * plays a seeded groove from its committed memory instead.
   */
  draft(ctx: BarContext, opts: { trade?: Part | null; revision?: number } = {}): Draft {
    const revision = opts.revision ?? 0;
    const asked = [...ctx.parts];
    const active = inOrder(asked);
    const snap = this.snapshot(ctx, active, opts.trade ?? null, revision);

    // Ask for intentions, in whatever order the roles come. Each sees only the snapshot and its own memory.
    const intentions: Partial<Record<Part, RoleIntention>> = {};
    const fallbacks: Partial<Record<Part, string>> = {};
    for (const role of asked) {
      try {
        const got = (this.policies[role] ?? passThrough(role))(snap, this.memoryOf(role));
        if (!got) fallbacks[role] = "no intention by the freeze";
        else if (got.role !== role || got.bar !== snap.bar || got.revision !== snap.revision) fallbacks[role] = "intention for another bar or role";
        else intentions[role] = got;
      } catch (e) {
        fallbacks[role] = `policy failed: ${why(e)}`;
      }
    }

    // Settle in the same order whatever order they were asked in. A rest is the role's own call but only on an ordinary bar:
    // the count-in and the final hit belong to the arrangement.
    const actions: Partial<Record<Part, RoleAction>> = {};
    for (const role of active) if (intentions[role]) actions[role] = intentions[role]!.action === "rest" && ctx.kind !== "play" ? "keep" : intentions[role]!.action;
    const plan: EnsemblePlan = {
      id: `${ctx.bar}.${revision}`, bar: ctx.bar, revision, slots: [...snap.slots], active, heard: [...snap.heard], actions,
    };

    // Realize. A role with no usable intention, or whose realization fails, plays its fallback.
    const events: Draft["events"] = {};
    const nextMemory: Memories = {};
    const played: Draft["played"] = {};
    for (const role of active) {
      const memory = this.memoryOf(role);
      let got: { events: NoteEvent[]; nextMemory: RoleMemory } | null = null;
      if (!fallbacks[role]) {
        try {
          got = realizeRole(role, ctx, memory, actions[role]);
          played[role] = actions[role];
        } catch (e) {
          fallbacks[role] = `realization failed: ${why(e)}`;
        }
      }
      if (!got) {
        try {
          got = realizeRole(role, ctx, memory, "keep");
        } catch (e) {
          // Even the groove failed: this role is silent for the bar and remembers nothing new.
          fallbacks[role] = `${fallbacks[role]}; fallback failed: ${why(e)}`;
          got = { events: [], nextMemory: memory };
        }
        played[role] = "keep";
      }
      events[role] = got.events;
      nextMemory[role] = got.nextMemory;
    }
    return { plan, events, nextMemory, played, fallbacks };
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
      this.memory[role] = frozen(draft.nextMemory[role]!);
      memory[role] = this.memory[role];
    }
    return {
      planId: plan.id, bar: plan.bar, played: { ...draft.played }, ...(Object.keys(draft.fallbacks).length ? { fallbacks: { ...draft.fallbacks } } : {}), memory, hash,
    };
  }
}
