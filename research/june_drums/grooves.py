"""One line per bar of a jam from `npm run neural-jam`: what a listener would follow. Usage: grooves.py jam.json [first:last]"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from kit import D, GM_TO_KIT, nearest_slot, SLOT_TICKS

jam = json.loads(Path(sys.argv[1]).read_text())
lo, hi = map(int, (sys.argv[2] if len(sys.argv) > 2 else "0:400").split(":"))
swing8 = jam["bars"][0]["genre"] in ("jazz", "blues-rock")


def line(ev, notes):
    row = ["·"] * 16
    for e in ev:
        if GM_TO_KIT[e["note"]] in notes and e["start"] < 4:
            _, s = nearest_slot(max(0, e["start"]))
            i = min(15, round(SLOT_TICKS[s] / 3))
            row[i] = "g" if e["vel"] < 40 else "-" if e["vel"] < 66 else "x" if e["vel"] < 96 else "X"
    return " ".join("".join(row[i : i + 4]) for i in range(0, 16, 4))


for b in jam["bars"]:
    if not lo <= b["bar"] < hi:
        continue
    ev = [e for e in b["events"] if e["part"] == "drums"]
    ev = b["grid"] or ev
    print(f"{b['bar']:3d} {b['section'][:7]:7s} L{b['level']} {'/'.join(b['stingers']):10s} K {line(ev, {D['kick']})}  S {line(ev, {D['snare'], D['stick'], D['clap']})}  C {line(ev, {D['hat'], D['openHat'], D['ride'], D['bell']})}  T {line(ev, {D['tomLo'], D['tomMid'], D['tomHi'], D['crash']})} {len(ev):2d}")
