"""Slakh2100 + Lakh clean MIDI + Groove MIDI Dataset -> straight-grid, 13-piece kit bars for June.

- GMD (Google Magenta, CC BY 4.0) is thirteen hours of human drummers: the only source of real ghost notes and dynamics.
- Slakh and Lakh bring whole bands, so June learns to listen. Songs whose velocities never move are flagged, and
  training leaves their velocity out of the loss.
- Lakh keeps Dom's artist splits. Slakh songs are drawn from Lakh too, so any training song that shares its bars with
  a held-out one is dropped.

Usage: .venv/bin/python research/june_drums/preprocess.py
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import pickle
import re
import sys
from collections import Counter, defaultdict
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import mido
import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import kit  # noqa: E402
from kit import AUTO, D, GM_TO_KIT  # noqa: E402

GMD_STYLE = {
    "rock": "ROCK", "punk": "ROCK", "country": "ROCK", "funk": "FUNK", "soul": "FUNK", "hiphop": "FUNK", "neworleans": "FUNK", "gospel": "FUNK",
    "jazz": "JAZZ", "blues": "BLUES", "pop": "POP", "dance": "POP", "latin": "LATIN", "afrobeat": "LATIN", "afrocuban": "LATIN",
    "reggae": "LATIN", "highlife": "LATIN", "middleeastern": "LATIN",
}


def map_style(primary: str, nuanced: str, conf: float, cons: float) -> str | None:
    """Dom's genre mapping (research/phase2_genres/preprocess_lakh.py), with Latin added."""
    p, n = primary.lower().strip(), nuanced.lower().strip()
    if "metal" in n or p == "metal":
        return "METAL" if conf >= 0.60 and cons >= 40 else None
    if "blues" in n or p == "blues":
        return "BLUES" if conf >= 0.55 and cons >= 35 else None
    if "jazz" in n or p == "jazz":
        return "JAZZ" if conf >= 0.60 and cons >= 40 else None
    if "latin" in n or p in ("latin", "reggae") or "salsa" in n or "bossa" in n:
        return "LATIN" if conf >= 0.60 and cons >= 40 else None
    if "funk" in n or p == "funk" or "disco" in n or "soul" in n:
        return "FUNK" if conf >= 0.60 and cons >= 40 else None
    if p == "rock" and conf >= 0.80 and cons >= 65 and n not in ("pop rock", "soft rock", "ballad"):
        return "ROCK"
    if p == "pop" and conf >= 0.80 and cons >= 65:
        return "POP"
    return None


def band_role(program: int) -> str:
    if 32 <= program <= 39:
        return "BASS"
    if 24 <= program <= 31:
        return "GUITAR"
    if program <= 23:
        return "KEYS"
    return "LEAD"


def read_midi(path: str) -> dict | None:
    """Drum and band onsets in beats, up to the first meter change away from 4/4."""
    try:
        mid = mido.MidiFile(path)
    except Exception:
        return None
    tpq = mid.ticks_per_beat
    if tpq <= 0 or sum(len(t) for t in mid.tracks) > 120_000:
        return None
    sigs, tempos = [], []
    drums: list[tuple[float, int, int]] = []
    band: dict[str, list[tuple[float, int, int]]] = defaultdict(list)
    for track in mid.tracks:
        t = 0
        prog: dict[int, int] = {}
        for m in track:
            t += m.time
            if m.type == "note_on" and m.velocity > 0:
                if m.channel == 9:
                    if m.note in GM_TO_KIT:
                        drums.append((t / tpq, GM_TO_KIT[m.note], m.velocity))
                else:
                    band[band_role(prog.get(m.channel, 0))].append((t / tpq, m.note, m.velocity))
            elif m.type == "program_change":
                prog[m.channel] = m.program
            elif m.type == "time_signature":
                sigs.append((t / tpq, m.numerator, m.denominator))
            elif m.type == "set_tempo":
                tempos.append(60e6 / max(m.tempo, 1))
    cut = float("inf")
    for at, num, den in sorted(sigs):
        if (num, den) != (4, 4):
            if at < 1:
                return None
            cut = at
            break
    bpm = float(np.clip(np.median(tempos), 50, 220)) if tempos else 120.0
    return {"drums": sorted(x for x in drums if x[0] < cut), "band": {r: sorted(x for x in v if x[0] < cut) for r, v in band.items()}, "bpm": bpm}


def build_song(job: dict) -> dict | None:
    raw = read_midi(job["path"])
    human = job["src"] == "gmd"
    if raw is None or len(raw["drums"]) < (6 if human else 64):
        return None
    on = np.array([x[0] for x in raw["drums"]])
    drum = np.array([x[1] for x in raw["drums"]])
    vel = np.array([x[2] for x in raw["drums"]])
    if human:
        # The drummers sit a little ahead of the click: line their quarter notes up with it.
        r = on - np.rint(on)
        near = r[np.abs(r) < 0.14]
        if len(near) >= 3:
            on = on - np.median(near)
    kind, p = kit.detect_swing(on)
    ticks = kit.quantize_drums(kit.unswing(on, kind, p), swung=kind == 1)
    ok = ticks >= 0
    ticks, drum, vel = ticks[ok], drum[ok], vel[ok]
    n_bars = int(ticks.max() // 48) + 1
    if n_bars > 420:
        return None

    # How the velocities move, drum by drum: none (a flat sequence), some, or like a person's.
    stds, distinct = [], []
    for d in np.unique(drum):
        v = vel[drum == d]
        if len(v) >= 12:
            stds.append((len(v), float(v.std())))
            distinct.append(len(np.unique(v)))
    spread = float(np.average([s for _, s in stds], weights=[n for n, _ in stds])) if stds else 0.0
    perf = 1 if human or (spread >= 11 and max(distinct, default=0) >= 8) else 0
    flat = not human and spread < 3.0

    bars_h: list[list] = [[] for _ in range(n_bars)]
    for t, d, v in zip(ticks, drum, vel):
        bars_h[t // 48].append((kit.TICK_TO_SLOT[int(t % 48)], int(d), kit.vel_bin(v)))
    bars_h = [kit.playable(b) for b in bars_h]
    if not human and sum(len(b) >= 4 for b in bars_h) < 16:
        return None

    band_bars: list[dict[str, list]] = [{} for _ in range(n_bars)]
    for role, notes in raw["band"].items():
        beats = kit.unswing(np.array([x[0] for x in notes]), kind, p)
        acc: dict[tuple[int, int], list[int]] = defaultdict(list)
        for b, (_, _, v) in zip(beats, notes):
            bar, slot = kit.nearest_slot(float(b))
            if bar < n_bars:
                acc[(bar, slot)].append(v)
        for (bar, slot), vs in sorted(acc.items()):
            band_bars[bar].setdefault(role, []).append((slot, kit.band_vel_bin(max(vs)), int(len(vs) >= 2)))

    crash = [kit.crash_label(b) for b in bars_h]
    bars = []
    for i, h in enumerate(bars_h):
        near = [bars_h[j] for j in range(max(0, i - 4), min(n_bars, i + 5)) if j != i and len(bars_h[j]) >= 4]
        bars.append({
            "drums": h, "band": band_bars[i], "n": len(h), "loud": kit.loudness(h),
            "time": kit.time_label(h), "cym": kit.cymbal_label(h), "crash": crash[i],
            "fill": kit.fill_label(h, near, i + 1 < n_bars and bool(crash[i + 1])) if h else 0,
        })
    sigs = {hashlib.md5(repr((b["drums"], sorted(b["band"].items()))).encode()).hexdigest()[:12] for b in bars if len(b["drums"]) >= 4 and b["band"]}
    return {"id": job["id"], "src": job["src"], "split": job["split"], "style": job["style"], "bpm": raw["bpm"], "swing": kind, "perf": perf, "flat": flat, "bars": bars, "sigs": sigs}


def lakh_jobs(lakh_dir: Path, dom_dir: Path, general_cap: int, per_style: int) -> list[dict]:
    artist_split = {}
    for sp in ("train", "validation", "test"):
        with open(dom_dir / f"{sp}.pkl", "rb") as f:
            for s in pickle.load(f):
                artist_split[s["artist"]] = sp
    pools: dict[str, list[tuple[float, dict]]] = defaultdict(list)
    versions: Counter = Counter()
    with open(lakh_dir / "lakh_clean_midi_genres.jsonl") as f:
        for line in f:
            r = json.loads(line)
            rel = r["midi_name"]
            parts = rel.split("/")
            artist = parts[1] if len(parts) >= 3 else "unknown"
            title = re.sub(r"(\.\d+)?\.mid$", "", parts[-1]).lower()
            versions[(artist, title)] += 1
            if versions[(artist, title)] > 2:
                continue
            conf, cons = float(r["primary_genre"]["confidence"]["mean"]), float(r["primary_genre"]["prediction_consistency"])
            style = map_style(r["primary_genre"]["genre"], r["nuanced_genre"]["genre"], conf, cons) or "GENERAL"
            split = artist_split.get(artist)
            if split is None:
                h = int(hashlib.md5(artist.encode()).hexdigest(), 16) % 100
                split = "test" if h < 3 else "validation" if h < 6 else "train"
            rnd = int(hashlib.md5(rel.encode()).hexdigest(), 16) / 2**128
            pools[style].append((rnd, {"id": rel, "path": str(lakh_dir / rel), "src": "lakh", "split": split, "style": style}))
    jobs = []
    for style, items in sorted(pools.items()):
        items.sort(key=lambda x: x[0])
        cap = general_cap if style == "GENERAL" else per_style
        jobs += [j for _, j in items[:cap]]
        print(f"  lakh {style:8s} {len(items):5d} songs -> {min(len(items), cap)} queued")
    return jobs


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, default=Path("research/data"))
    ap.add_argument("--out", type=Path, default=Path("research/data/june_processed"))
    ap.add_argument("--general-cap", type=int, default=2200)
    ap.add_argument("--per-style", type=int, default=1300)
    ap.add_argument("--workers", type=int, default=min(16, os.cpu_count() or 4))
    args = ap.parse_args()

    jobs = []
    gmd = args.data / "gmd_raw" / "groove"
    with open(gmd / "info.csv") as f:
        for r in csv.DictReader(f):
            if r["time_signature"] == "4-4":
                st = GMD_STYLE.get(r["style"].split("/")[0], "GENERAL")
                jobs.append({"id": "gmd:" + r["id"], "path": str(gmd / r["midi_filename"]), "src": "gmd", "split": r["split"], "style": st})
    for sp in ("train", "validation", "test"):
        for p in sorted((args.data / "slakh2100/Slakh2100_MIDIs/slakh2100_flac_redux" / sp).glob("Track*/all_src.mid")):
            jobs.append({"id": "slakh:" + p.parent.name, "path": str(p), "src": "slakh", "split": sp, "style": "GENERAL"})
    jobs += lakh_jobs(args.data / "lakh_genres", args.data / "lakh_processed", args.general_cap, args.per_style)

    with ProcessPoolExecutor(args.workers) as ex:
        songs = [s for s in ex.map(build_song, jobs, chunksize=16) if s is not None]
    print(f"{len(songs)}/{len(jobs)} songs parsed")

    held: dict[str, set[int]] = defaultdict(set)
    for i, s in enumerate(songs):
        if s["split"] != "train":
            for g in s["sigs"]:
                held[g].add(i)
    kept, dropped = [], 0
    for s in songs:
        if s["split"] == "train" and s["sigs"]:
            hits = Counter(i for g in s["sigs"] for i in held.get(g, ()))
            if hits and hits.most_common(1)[0][1] > 0.25 * len(s["sigs"]):
                dropped += 1
                continue
        kept.append(s)
    print(f"dropped {dropped} training songs that are held-out songs under another name")

    args.out.mkdir(parents=True, exist_ok=True)
    for sp in ("train", "validation", "test"):
        rows = [s for s in kept if s["split"] == sp]
        for s in rows:
            s.pop("sigs")
        with open(args.out / f"{sp}.pkl", "wb") as f:
            pickle.dump(rows, f, protocol=pickle.HIGHEST_PROTOCOL)
        bars = [b for s in rows for b in s["bars"] if b["drums"]]
        c = lambda k: {a: round(100 * n / max(1, len(bars)), 1) for a, n in sorted(Counter(b[k] for b in bars).items())}  # noqa: E731
        print(f"[{sp}] songs {len(rows)} {dict(Counter(s['src'] for s in rows))} bars {len(bars)} | styles {dict(Counter(s['style'] for s in rows))}")
        print(f"   swing {dict(Counter(s['swing'] for s in rows))} human {sum(s['perf'] for s in rows)} flat {sum(s['flat'] for s in rows)} | time {c('time')} cym {c('cym')} fill {c('fill')} crash {c('crash')}")


if __name__ == "__main__":
    main()
