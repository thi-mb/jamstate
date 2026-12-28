"""Print bars from the processed data as drum tab, to check quantizing, un-swinging and labels by eye."""

import random
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from data import load
from kit import KIT, N_SLOTS, SLOT_TICKS

V = ".-oxXA"


def tab(hits, triplets=None):
    trip = triplets if triplets is not None else any(SLOT_TICKS[s] % 12 in (4, 8) for s, _, _ in hits)
    cols = [s for s in range(N_SLOTS) if trip or SLOT_TICKS[s] % 3 == 0]
    rows = []
    for d, name in enumerate(KIT):
        at = {s: v for s, x, v in hits if x == d}
        if at:
            rows.append(f"  {name:8s}|" + "".join((" " if s % 6 == 0 and s else "") + ("g.-oxX"[at[s]] if s in at else "·") for s in cols) + "|")
    return "\n".join(rows)


if __name__ == "__main__":
    songs = load(Path("research/data/june_processed/validation.pkl"))
    from collections import Counter
    for st in ("JAZZ", "BLUES", "FUNK", "ROCK"):
        for src in ("gmd", "lakh"):
            print(st, src, "swing kinds", Counter(s["swing"] for s in songs if s["style"] == st and s["src"] == src))
    rnd = random.Random(int(sys.argv[1]) if len(sys.argv) > 1 else 0)
    for want in (("JAZZ", "gmd", 1), ("BLUES", "lakh", 1), ("FUNK", "gmd", 0), ("ROCK", "lakh", 0)):
        pool = [s for s in songs if (s["style"], s["src"], s["swing"]) == want and len(s["bars"]) > 12]
        s = rnd.choice(pool)
        i = rnd.randrange(4, len(s["bars"]) - 4)
        for j in range(i, i + 3):
            b = s["bars"][j]
            print(f"{want} {s['id'][:50]} bpm {s['bpm']:.0f} bar {j} time {b['time']} cym {b['cym']} fill {b['fill']} crash {b['crash']} n {b['n']} loud {b['loud']:.0f}")
            print(tab(b["drums"]))
    for lab in (1, 2):
        print("FILL", lab)
        for _ in range(3):
            s = rnd.choice(songs)
            c = [b for b in s["bars"] if b["fill"] == lab]
            if c:
                print(tab(rnd.choice(c)["drums"]), "\n")
