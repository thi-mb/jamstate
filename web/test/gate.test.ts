// The hands-on gate's three takes (core/gate.ts, npm run blind): A differs from
// the jam (B) only in the comping, and the comping it has is the v0.7 band's (O).
import { describe, expect, it } from "vitest";
import { NoteTracker } from "../src/core/features";
import { gateTakes } from "../src/core/gate";
import { LISTENING_VERSION, MUSICIANS_VERSION } from "../src/core/musicians";
import { SessionRecorder, type SessionFile } from "../src/core/session";
import type { NoteEvent, Part } from "../src/core/types";
import { CHARTS, engineFor, SONGS } from "./musicians-songs";

/** The player's two-bar riff: the second bar leaves beat four open. */
const RIFF = [[0, 0.75, 1.25, 1.5, 2, 2.75, 3.25], [0, 0.75, 1.25, 1.5, 2, 2.75]];

function jam(lineup: Part[], seed: number, version: number | null = MUSICIANS_VERSION): SessionFile {
  const spec = { ...SONGS.find((s) => s.name === "funk trio")!, lineup, seed, steps: {} };
  const musicians = version === null ? undefined : { version };
  const engine = engineFor(spec, musicians ? { musicians } : {});
  const rec = new SessionRecorder({ chart: CHARTS.funk, genre: "funk", swing: null, band: engine.band, seed, countIn: 0, config: {}, leader: "none", everyBars: 1, ...(musicians ? { musicians } : {}) });
  const tracker = new NoteTracker();
  engine.listenTo(tracker);
  for (let b = 0; b < 24; b++) {
    const plan = engine.nextBar();
    if (!plan) break;
    rec.bar(plan);
    if (b < 4 || b >= 22) continue;
    for (const at of RIFF[(b - 4) % 2]) {
      const on = b * 4 + at;
      tracker.noteOn(on, 60, 95);
      tracker.noteOff(on + 0.2, 60);
      rec.note(on, 60, 95);
      rec.note(on + 0.2, 60, 0);
    }
  }
  return JSON.parse(JSON.stringify(rec.finish(engine)));
}

const of = (events: NoteEvent[], parts: readonly string[]) => events.filter((e) => parts.includes(e.part));

describe("the hands-on gate's takes", () => {
  it.each([1, 2, 3])("in the trio, A is the jam with the v0.7 keys, and differs only where the drummer caught (seed %i)", (seed) => {
    const g = gateTakes(jam(["drums", "bass", "chords"], seed));
    expect(g.problem).toBeUndefined();
    expect(g.compers).toEqual(["chords"]);
    const caught = g.b.filter((p) => p.commit?.played.drums === "catch").map((p) => p.bar);
    expect(caught.length).toBeGreaterThan(2);
    for (const [i, a] of g.a.entries()) {
      expect(of(a.events, ["drums", "bass", "player"]), `bar ${a.bar}`).toEqual(of(g.b[i].events, ["drums", "bass", "player"]));
      expect(of(a.events, ["chords"]), `bar ${a.bar}`).toEqual(of(g.o[i].events, ["chords"]));
    }
    expect(g.bars.length).toBeGreaterThan(0);
    for (const d of g.bars) {
      expect(caught, `bar ${d.bar}`).toContain(d.bar);
      expect(d.onlyB, `bar ${d.bar}`).toBe(0);
    }
  });

  it("with guitar, A takes the keys and the guitar of the v0.7 band", () => {
    const g = gateTakes(jam(["drums", "bass", "chords", "guitar"], 1));
    expect(g.compers).toEqual(["chords", "guitar"]);
    for (const [i, a] of g.a.entries()) {
      expect(of(a.events, ["drums", "bass"])).toEqual(of(g.b[i].events, ["drums", "bass"]));
      if (!g.harmonyKept.includes(a.bar)) expect(of(a.events, ["chords", "guitar"])).toEqual(of(g.o[i].events, ["chords", "guitar"]));
    }
  });

  it("says so when there is nothing to compare", () => {
    expect(gateTakes(jam(["drums", "bass", "chords"], 1, null)).problem).toMatch(/musicians were off/);
    expect(gateTakes(jam(["drums", "bass"], 1, LISTENING_VERSION)).problem).toMatch(/no keys or guitar/);
  });
});
