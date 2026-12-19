"""Preprocess Slakh2100 Redux MIDI files into bar-aligned multi-track datasets.

- Parses all_src.mid using mido across multiple CPU workers.
- Extracts 4/4 bars quantized to 48 ticks/bar (12 ticks per beat).
- Separates roles: DRUMS, BASS (monophonic target), GUITAR, KEYS, OTHER.
- Extracts per-bar chord labels STRICTLY from non-bass pitched tracks (no target leakage!).
- Preserves official Slakh2100 Redux song-level train / validation / test splits.
"""

from __future__ import annotations

import argparse
import os
import pickle
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import mido
import numpy as np

from tokenizer import (
    BASS_PITCH_MAX,
    BASS_PITCH_MIN,
    CHORD_N,
    PITCH_MAX,
    PITCH_MIN,
    TICKS_PER_BAR,
    TICKS_PER_BEAT,
    fold_pitch,
    gm_drum_to_role,
    quantize_dur,
    quantize_vel,
)

# Precompute 24 major/minor triad templates (12-dim L2-normalized)
_CHORD_TEMPLATES = np.zeros((24, 12), dtype=np.float32)
for r in range(12):
    # Major: root, major 3rd, fifth
    _CHORD_TEMPLATES[r, r] = 1.0
    _CHORD_TEMPLATES[r, (r + 4) % 12] = 0.85
    _CHORD_TEMPLATES[r, (r + 7) % 12] = 0.90
    _CHORD_TEMPLATES[r] /= np.linalg.norm(_CHORD_TEMPLATES[r])
    # Minor: root, minor 3rd, fifth
    _CHORD_TEMPLATES[12 + r, r] = 1.0
    _CHORD_TEMPLATES[12 + r, (r + 3) % 12] = 0.85
    _CHORD_TEMPLATES[12 + r, (r + 7) % 12] = 0.90
    _CHORD_TEMPLATES[12 + r] /= np.linalg.norm(_CHORD_TEMPLATES[12 + r])


def classify_role(channel: int, program: int) -> str:
    if channel == 9:
        return "DRUMS"
    if 32 <= program <= 39:
        return "BASS"
    if 24 <= program <= 31:
        return "GUITAR"
    if 0 <= program <= 23:
        return "KEYS"
    return "OTHER"


def estimate_bar_chord(pc_hist: np.ndarray) -> int:
    total = float(pc_hist.sum())
    if total < 1e-3:
        return CHORD_N
    norm = pc_hist / (np.linalg.norm(pc_hist) + 1e-8)
    scores = _CHORD_TEMPLATES @ norm
    best = int(np.argmax(scores))
    if scores[best] < 0.35:
        return CHORD_N
    return best


def parse_midi_file(args: tuple[str, str]) -> dict | None:
    song_id, midi_path = args
    try:
        mid = mido.MidiFile(midi_path)
    except Exception:
        return None

    tpq = mid.ticks_per_beat
    if tpq <= 0:
        return None

    # Gather time signatures, tempo, and note events across all tracks
    time_sigs: list[tuple[int, int, int]] = []  # (abs_tick, num, den)
    tempos: list[tuple[int, float]] = []
    raw_notes: list[tuple[int, int, str, int, int]] = []  # (start_t, end_t, role, pitch, vel)

    for track in mid.tracks:
        abs_t = 0
        # Track active program per MIDI channel
        chan_prog: dict[int, int] = defaultdict(int)
        # Active note-ons: (channel, pitch) -> list of (start_t, vel, program)
        active: dict[tuple[int, int], list[tuple[int, int, int]]] = defaultdict(list)

        for msg in track:
            abs_t += msg.time
            if msg.type == "time_signature":
                time_sigs.append((abs_t, msg.numerator, msg.denominator))
            elif msg.type == "set_tempo":
                bpm = 60_000_000.0 / max(msg.tempo, 1)
                tempos.append((abs_t, bpm))
            elif msg.type == "program_change":
                chan_prog[msg.channel] = msg.program
            elif msg.type == "note_on" and msg.velocity > 0:
                prog = chan_prog[msg.channel]
                active[(msg.channel, msg.note)].append((abs_t, msg.velocity, prog))
            elif msg.type == "note_off" or (msg.type == "note_on" and msg.velocity == 0):
                key = (msg.channel, msg.note)
                if active[key]:
                    st, vel, prog = active[key].pop(0)
                    dur = max(1, abs_t - st)
                    role = classify_role(msg.channel, prog)
                    raw_notes.append((st, st + dur, role, msg.note, vel))

        # Close any dangling notes
        for (ch, pitch), opens in active.items():
            for st, vel, prog in opens:
                role = classify_role(ch, prog)
                raw_notes.append((st, st + tpq, role, pitch, vel))

    if not raw_notes:
        return None

    # Verify predominant 4/4 time signature
    time_sigs.sort(key=lambda x: x[0])
    if time_sigs:
        # Reject songs that aren't primarily 4/4
        non_44 = [ts for ts in time_sigs if not (ts[1] == 4 and ts[2] == 4)]
        if non_44 and (time_sigs[0][1] != 4 or time_sigs[0][2] != 4):
            return None
        # If there's a later meter change, truncate before it
        cutoff_tick = non_44[0][0] if non_44 else 10**12
    else:
        cutoff_tick = 10**12

    bpm = float(np.median([t[1] for t in tempos])) if tempos else 120.0
    bpm = float(np.clip(bpm, 55.0, 200.0))

    bar_ticks_raw = tpq * 4
    max_tick = min(cutoff_tick, max(n[1] for n in raw_notes))
    n_bars = int(max_tick // bar_ticks_raw)
    if n_bars < 12 or n_bars > 400:
        return None

    # Accumulate quantized events per bar
    bars_drums: list[dict[tuple[int, int], int]] = [{} for _ in range(n_bars)]
    bars_bass_raw: list[dict[int, list[tuple[int, int, int]]]] = [defaultdict(list) for _ in range(n_bars)]
    bars_pitched: dict[str, list[dict[tuple[int, int], tuple[int, int]]]] = {
        "GUITAR": [{} for _ in range(n_bars)],
        "KEYS": [{} for _ in range(n_bars)],
        "OTHER": [{} for _ in range(n_bars)],
    }
    bars_pc_hist = np.zeros((n_bars, 12), dtype=np.float32)

    scale = TICKS_PER_BAR / float(bar_ticks_raw)

    for st, et, role, pitch, vel in raw_notes:
        if st >= cutoff_tick:
            continue
        q_start = int(round(st * scale))
        bar_idx = q_start // TICKS_PER_BAR
        pos = q_start % TICKS_PER_BAR
        if bar_idx < 0 or bar_idx >= n_bars:
            continue

        q_dur = max(1, int(round((et - st) * scale)))
        q_dur_clamped = min(TICKS_PER_BAR, q_dur)
        vel_b = quantize_vel(vel)
        dur_b = quantize_dur(q_dur_clamped)

        if role == "DRUMS":
            d_role = gm_drum_to_role(pitch)
            key = (pos, d_role)
            if key not in bars_drums[bar_idx] or vel_b > bars_drums[bar_idx][key]:
                bars_drums[bar_idx][key] = vel_b
        elif role == "BASS":
            p = fold_pitch(pitch, BASS_PITCH_MIN, BASS_PITCH_MAX)
            bars_bass_raw[bar_idx][pos].append((p, vel_b, q_dur_clamped))
        else:
            p = fold_pitch(pitch, PITCH_MIN, PITCH_MAX)
            key = (pos, p)
            prev = bars_pitched[role][bar_idx].get(key)
            if prev is None or vel_b > prev[0]:
                bars_pitched[role][bar_idx][key] = (vel_b, dur_b)

            # Accumulate non-bass pitch-class energy for chord detection (including sustain across bars)
            beat_weight = 1.35 if (pos % TICKS_PER_BEAT == 0) else 1.0
            energy = (vel / 127.0) * min(q_dur_clamped, 24) * beat_weight
            # Keys & Guitar carry slightly higher harmonic weight than pads/leads
            role_w = 1.2 if role in ("KEYS", "GUITAR") else 0.7
            bars_pc_hist[bar_idx, p % 12] += energy * role_w

    # Assemble clean bar dicts
    bars: list[dict] = []
    active_bass_bars = 0
    active_band_bars = 0

    for b in range(n_bars):
        drums = sorted([(pos, d_role, vb) for (pos, d_role), vb in bars_drums[b].items()])

        # Monophonic bass: at each onset pos, pick the lowest pitch (classic bass root rule),
        # and clamp duration so it doesn't overlap the next bass onset in the bar.
        bass_positions = sorted(bars_bass_raw[b].keys())
        bass: list[tuple[int, int, int, int]] = []
        for idx_p, pos in enumerate(bass_positions):
            cands = bars_bass_raw[b][pos]
            # Sort by (pitch asc, vel desc) -> lowest pitch wins
            cands.sort(key=lambda x: (x[0], -x[1]))
            p, vb, raw_d = cands[0]
            if idx_p + 1 < len(bass_positions):
                max_d = max(1, bass_positions[idx_p + 1] - pos)
                raw_d = min(raw_d, max_d)
            bass.append((pos, p, vb, quantize_dur(raw_d)))

        guitar = sorted([(pos, p, vb, db) for (pos, p), (vb, db) in bars_pitched["GUITAR"][b].items()])
        keys = sorted([(pos, p, vb, db) for (pos, p), (vb, db) in bars_pitched["KEYS"][b].items()])
        other = sorted([(pos, p, vb, db) for (pos, p), (vb, db) in bars_pitched["OTHER"][b].items()])

        chord = estimate_bar_chord(bars_pc_hist[b])
        if bass:
            active_bass_bars += 1
        if drums or guitar or keys or other:
            active_band_bars += 1

        bars.append({
            "drums": drums,
            "bass": bass,
            "guitar": guitar,
            "keys": keys,
            "other": other,
            "chord": chord,
        })

    # Trim leading/trailing completely empty bars
    first_nonempty = next(
        (i for i, bar in enumerate(bars) if bar["drums"] or bar["bass"] or bar["guitar"] or bar["keys"] or bar["other"]),
        None,
    )
    if first_nonempty is None:
        return None
    last_nonempty = max(
        i for i, bar in enumerate(bars) if bar["drums"] or bar["bass"] or bar["guitar"] or bar["keys"] or bar["other"]
    )
    bars = bars[first_nonempty : last_nonempty + 1]

    if len(bars) < 12 or active_bass_bars < 8 or active_band_bars < 12:
        return None

    return {
        "song_id": song_id,
        "bpm": bpm,
        "bars": bars,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--slakh-root",
        type=Path,
        default=Path("research/data/slakh2100/Slakh2100_MIDIs/slakh2100_flac_redux"),
    )
    parser.add_argument("--out-dir", type=Path, default=Path("research/data/slakh_processed"))
    parser.add_argument("--workers", type=int, default=min(16, os.cpu_count() or 4))
    args = parser.parse_args()

    args.out_dir.mkdir(parents=True, exist_ok=True)

    for split in ("train", "validation", "test"):
        split_dir = args.slakh_root / split
        midi_files = sorted(split_dir.glob("Track*/all_src.mid"))
        jobs = [(p.parent.name, str(p)) for p in midi_files]

        songs: list[dict] = []
        with ProcessPoolExecutor(max_workers=args.workers) as ex:
            for res in ex.map(parse_midi_file, jobs, chunksize=8):
                if res is not None:
                    songs.append(res)

        total_bars = sum(len(s["bars"]) for s in songs)
        bass_bars = sum(sum(1 for b in s["bars"] if b["bass"]) for s in songs)
        chord_bars = sum(sum(1 for b in s["bars"] if b["chord"] < CHORD_N) for s in songs)
        bass_notes = sum(sum(len(b["bass"]) for b in s["bars"]) for s in songs)

        out_path = args.out_dir / f"{split}.pkl"
        with open(out_path, "wb") as f:
            pickle.dump(songs, f, protocol=pickle.HIGHEST_PROTOCOL)

        print(
            f"[{split:10s}] songs={len(songs):4d}/{len(jobs):4d} | "
            f"bars={total_bars:6d} | bass_bars={bass_bars:6d} ({100*bass_bars/max(total_bars,1):.1f}%) | "
            f"chord_bars={100*chord_bars/max(total_bars,1):.1f}% | "
            f"avg_bass_notes/active_bar={bass_notes/max(bass_bars,1):.2f} -> {out_path}"
        )


if __name__ == "__main__":
    main()
