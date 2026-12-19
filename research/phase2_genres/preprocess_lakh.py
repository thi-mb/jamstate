"""Preprocess lakh-clean-midi-genres into 6 clean, high-contrast genres for Phase 2.

Target genres (matching reserved <STYLE:...> tokens in our 198-token vocab):
  ROCK, JAZZ, FUNK, METAL, BLUES, POP

- Filters by classifier confidence & consistency so labels are crisp.
- Reuses Phase 1's parse_midi_file (4/4 bars, 48 ticks/bar, leak-free chords, monophonic bass).
- Artist-grouped stratified split into train / validation / test (zero artist leakage across splits).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import pickle
import random
import sys
from collections import Counter, defaultdict
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

sys.path.append(str(Path(__file__).resolve().parent.parent / "bass_mvp"))
from preprocess import parse_midi_file  # noqa: E402
from tokenizer import CHORD_N  # noqa: E402


def map_to_style(primary: str, nuanced: str, conf: float, cons: float) -> str | None:
    """Map Lakh primary + nuanced genre into one of 6 crisp jamstate styles."""
    p = primary.lower().strip()
    n = nuanced.lower().strip()

    # Priority 1: Distinct high-contrast genres from nuanced or primary
    if "metal" in n or p == "metal":
        if conf >= 0.60 and cons >= 40.0:
            return "METAL"
        return None

    if "blues" in n or p == "blues":
        if conf >= 0.55 and cons >= 35.0:
            return "BLUES"
        return None

    if "jazz" in n or p == "jazz" or "bossa nova" in n:
        if conf >= 0.60 and cons >= 40.0:
            return "JAZZ"
        return None

    if "funk" in n or p == "funk" or "disco" in n or "soul" in n:
        if conf >= 0.60 and cons >= 40.0:
            return "FUNK"
        return None

    # R&B with strong confidence folds cleanly into FUNK/R&B groove family only if nuanced is funk/soul
    if p == "r&b" and conf >= 0.85 and cons >= 65.0 and n in ("r&b", "soul", "funk", "neo soul"):
        return "FUNK"

    # Rock (keep high-confidence clean rock; avoid pop-rock blurring)
    if p == "rock" and conf >= 0.80 and cons >= 65.0 and n not in ("pop rock", "soft rock", "ballad"):
        return "ROCK"

    # Pop (high-confidence clean pop)
    if p == "pop" and conf >= 0.80 and cons >= 65.0:
        return "POP"

    return None


def _parse_job(job: tuple[str, str, str, str]) -> dict | None:
    song_id, midi_path, style, artist = job
    res = parse_midi_file((song_id, midi_path))
    if res is None:
        return None
    # Require active drums + active harmony so the bassist actually has a full band to react to
    bars = res["bars"]
    drum_bars = sum(1 for b in bars if len(b["drums"]) >= 2)
    harm_bars = sum(1 for b in bars if b["guitar"] or b["keys"])
    if drum_bars < 10 or harm_bars < 10:
        return None
    res["style"] = style
    res["artist"] = artist
    return res


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--lakh-dir", type=Path, default=Path("research/data/lakh_genres"))
    parser.add_argument("--out-dir", type=Path, default=Path("research/data/lakh_processed"))
    parser.add_argument("--max-per-genre", type=int, default=900)
    parser.add_argument("--workers", type=int, default=min(16, os.cpu_count() or 4))
    args = parser.parse_args()

    jsonl_path = args.lakh_dir / "lakh_clean_midi_genres.jsonl"
    by_genre: dict[str, list[tuple[float, str, str, str]]] = defaultdict(list)

    with open(jsonl_path, "r") as f:
        for line in f:
            d = json.loads(line)
            pg = d["primary_genre"]["genre"]
            ng = d["nuanced_genre"]["genre"]
            conf = float(d["primary_genre"]["confidence"]["mean"])
            cons = float(d["primary_genre"]["prediction_consistency"])
            style = map_to_style(pg, ng, conf, cons)
            if style is None:
                continue
            rel = d["midi_name"]
            full_path = args.lakh_dir / rel
            if not full_path.exists():
                continue
            parts = rel.split("/")
            artist = parts[1] if len(parts) >= 3 else "unknown"
            # Score by confidence * consistency so we pick cleanest tracks when capping ROCK/POP
            score = conf * (cons / 100.0)
            sid = hashlib.md5(rel.encode()).hexdigest()[:12]
            by_genre[style].append((score, sid, str(full_path), artist))

    rng = random.Random(42)
    jobs: list[tuple[str, str, str, str]] = []
    print("Candidate MIDI counts before parsing:")
    for style in sorted(by_genre.keys()):
        items = by_genre[style]
        # Sort by quality score descending, cap big genres at max_per_genre * 1.4 before parse filtering
        items.sort(key=lambda x: -x[0])
        cap = int(args.max_per_genre * 1.5)
        if len(items) > cap:
            # Take top 70% highest confidence + 30% random from rest for artist diversity
            top_n = int(cap * 0.7)
            rest = items[top_n:]
            rng.shuffle(rest)
            items = items[:top_n] + rest[: cap - top_n]
        print(f"  {style:8s}: {len(by_genre[style]):5d} total -> {len(items):4d} queued")
        for _, sid, path, artist in items:
            jobs.append((f"{style}_{sid}", path, style, artist))

    print(f"\nParsing {len(jobs)} candidate MIDIs across {args.workers} workers...")
    parsed_by_genre: dict[str, list[dict]] = defaultdict(list)
    with ProcessPoolExecutor(max_workers=args.workers) as ex:
        for res in ex.map(_parse_job, jobs, chunksize=12):
            if res is not None:
                parsed_by_genre[res["style"]].append(res)

    # Cap each genre cleanly and perform artist-grouped stratified train/val/test split (84/8/8)
    splits: dict[str, list[dict]] = {"train": [], "validation": [], "test": []}
    split_genre_counts: dict[str, Counter] = {k: Counter() for k in splits}

    for style in sorted(parsed_by_genre.keys()):
        songs = parsed_by_genre[style]
        rng.shuffle(songs)
        songs = songs[: args.max_per_genre]

        # Group by artist so no artist leaks across train/val/test!
        by_artist: dict[str, list[dict]] = defaultdict(list)
        for s in songs:
            by_artist[s["artist"]].append(s)

        artists = list(by_artist.keys())
        rng.shuffle(artists)

        n_tot = len(songs)
        target_test = max(20, int(0.08 * n_tot))
        target_val = max(20, int(0.08 * n_tot))

        cur_test = cur_val = 0
        for a in artists:
            group = by_artist[a]
            if cur_test < target_test and len(group) <= max(12, target_test):
                splits["test"].extend(group)
                split_genre_counts["test"][style] += len(group)
                cur_test += len(group)
            elif cur_val < target_val and len(group) <= max(12, target_val):
                splits["validation"].extend(group)
                split_genre_counts["validation"][style] += len(group)
                cur_val += len(group)
            else:
                splits["train"].extend(group)
                split_genre_counts["train"][style] += len(group)

    args.out_dir.mkdir(parents=True, exist_ok=True)
    for sp_name, sp_songs in splits.items():
        out_path = args.out_dir / f"{sp_name}.pkl"
        with open(out_path, "wb") as f:
            pickle.dump(sp_songs, f, protocol=pickle.HIGHEST_PROTOCOL)
        total_bars = sum(len(s["bars"]) for s in sp_songs)
        chord_bars = sum(sum(1 for b in s["bars"] if b["chord"] < CHORD_N) for s in sp_songs)
        g_str = ", ".join(f"{g}:{split_genre_counts[sp_name][g]}" for g in sorted(parsed_by_genre.keys()))
        print(
            f"[{sp_name:10s}] songs={len(sp_songs):4d} | bars={total_bars:6d} | "
            f"chords={100*chord_bars/max(total_bars,1):.1f}% | {g_str} -> {out_path}"
        )


if __name__ == "__main__":
    main()
