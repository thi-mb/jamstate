import { describe, expect, it } from "vitest";
import { loadChart } from "../src/core/chart";
import { Engine } from "../src/core/engine";
import { openingChords, roomChords } from "../src/ui/listening-room";
import lateSet from "../public/charts/late-set.json";
import nightShift from "../public/charts/night-shift.json";

describe("Listening Room chord window", () => {
  const jazz = loadChart(lateSet);
  const song = new Engine(jazz, { countIn: 1 });
  const count = song.nextBar()!;
  const intro = song.nextBar()!;

  it("previews the first two changes before play and the entry during count-in", () => {
    expect(openingChords(jazz)).toEqual(["Cm7", "F7"]);
    expect(openingChords(loadChart(nightShift))).toEqual(["Fm", "Db"]);
    expect(roomChords(jazz, count, 3)).toEqual({ currentChord: null, nextChord: "Cm7", anticipate: true });
  });

  it("moves the second chord to Now at the mid-bar beat, looking into the following section", () => {
    const last = { ...intro, barInSection: 3 };
    expect(roomChords(jazz, last, 1.99)).toEqual({ currentChord: "Cm7", nextChord: "F7", anticipate: true });
    expect(roomChords(jazz, last, 2)).toEqual({ currentChord: "F7", nextChord: "Bbmaj7", anticipate: false });
    expect(roomChords(jazz, last, 3, intro).nextChord).toBe("Cm7");
    expect(roomChords(jazz, { ...last, kind: "ending" }, 3).nextChord).toBeNull();
  });

  it("follows the live harmony even when it differs from the printed chart", () => {
    const live = { ...intro, chords: ["G", "D"], liveHarmony: true };
    expect(roomChords(jazz, live, 0, undefined, "A")).toMatchObject({ currentChord: "G", nextChord: "D" });
    expect(roomChords(jazz, live, 2, undefined, "A")).toMatchObject({ currentChord: "D", nextChord: "A" });
  });
});
