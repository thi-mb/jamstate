"""Render bars written by `npm run neural-jam` to a WAV with jamstate's own samples.

Usage: .venv/bin/python research/june_drums/render.py jam.json out.wav [--bars 0:24] [--solo drums,bass]
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np
import soundfile as sf

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "research" / "bass_mvp"))  # first: both folders have an evaluate.py
from render_audio import SAMPLE_RATE, JamstateSampler  # noqa: E402

MIX = {"drums": (0.62, 0.0), "bass": (0.80, 0.0), "chords": (0.30, 0.35), "guitar": (0.26, -0.4), "pad": (0.2, 0.1), "percussion": (0.3, 0.3), "player": (0.5, -0.12)}
HATS = {42, 44, 46}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("jam", type=Path)
    ap.add_argument("out", type=Path)
    ap.add_argument("--bars", default="0:400")
    ap.add_argument("--solo", default="")
    ap.add_argument("--player", default="clean")
    args = ap.parse_args()
    jam = json.loads(args.jam.read_text())
    lo, hi = map(int, args.bars.split(":"))
    solo = set(filter(None, args.solo.split(",")))
    s = JamstateSampler(ROOT / "web/public/samples")

    bpb = jam.get("bpb", 4)
    t, notes, starts = 0.0, [], {}
    for b in jam["bars"]:
        spb = 60 / b["bpm"]
        starts[b["bar"]] = (t, spb)
        if lo <= b["bar"] < hi:
            for e in b["events"]:
                inst = (b["band"].get(e["part"]) or {}).get("instrument")
                if inst in s.manifest and (not solo or e["part"] in solo):
                    notes.append((t + e["start"] * spb, inst, e["part"], e["note"], e["vel"], e["dur"] * spb))
        t += bpb * spb
    on: dict[int, tuple[float, int]] = {}
    for beat, note, vel, *_ in sorted(jam["player"], key=lambda e: e[0]) if not solo or "player" in solo else []:
        bar = int(beat // bpb)
        if bar not in starts:
            continue
        at = starts[bar][0] + (beat % bpb) * starts[bar][1]
        if vel:
            on[note] = (at, vel)
        elif note in on:
            a, v = on.pop(note)
            if lo <= bar < hi:
                notes.append((a, args.player, "player", note, v, at - a))
    first = starts[max(lo, min(starts))][0]
    notes.sort()
    hats = [n[0] for n in notes if n[2] == "drums" and n[3] in HATS]
    end = max(n[0] for n in notes) - first + 3
    mix = np.zeros((int(end * SAMPLE_RATE), 2), dtype=np.float32)
    for at, inst, part, note, vel, dur in notes:
        kit = s.manifest[inst].get("kind") == "kit"
        w = s.render_note(inst, note, vel, None if kit else max(0.07, dur))
        if part == "drums" and note == 46:
            # The next hat closes an open one.
            cut = next((h for h in hats if h > at + 0.02), None)
            if cut is not None:
                n = int((cut - at) * SAMPLE_RATE)
                w = w[: n + 600].copy()
                w[n:] *= np.linspace(1, 0, len(w[n:]))
        gain, pan = MIX[part]
        a = max(0, int((at - first) * SAMPLE_RATE))
        w = w[: len(mix) - a] * gain
        ang = (pan + 1) * np.pi / 4
        mix[a : a + len(w), 0] += w * np.cos(ang)
        mix[a : a + len(w), 1] += w * np.sin(ang)
    mix = np.tanh(mix * (1.0 / max(1e-6, np.percentile(np.abs(mix), 99.9)))) * 0.85
    args.out.parent.mkdir(parents=True, exist_ok=True)
    sf.write(args.out, mix, SAMPLE_RATE, subtype="PCM_16")
    print(f"{args.out} {len(mix) / SAMPLE_RATE:.0f}s, {len(notes)} notes")


if __name__ == "__main__":
    main()
