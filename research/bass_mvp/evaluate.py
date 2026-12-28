"""Comprehensive evaluation suite for all three bass accompaniment architectures.

Measures:
1. Held-out test loss & perplexity across 3 modes:
   - Chart mode (overall, chord-change bars, steady bars)
   - Ear-only mode (Bar-N chord hidden)
   - Cold-start band-only mode (bass self-history hidden)
2. Autoregressive 16-bar rollout musicality (vs. Real Bassist ground truth):
   - Chord-tone rate, root-on-beat-1 rate, band pitch-class match
   - Kick-drum onset lock (precision/recall/F1 within +-1 tick)
   - Note density & pitch range realism
3. Causal reactivity probes:
   - Silence drop probe (band mutes -> does bass drop out?)
   - Chord shift probe (transpose Bar-N chord +5 semitones -> does beat-1 follow?)
   - Energy build probe (sparse/quiet band vs dense/loud band -> does bass respond?)
4. Single-bar real-time generation latency (GPU & CPU, ms/bar median & p95).
"""

from __future__ import annotations

import argparse
import copy
import json
import pickle
import random
import time
from pathlib import Path

import numpy as np
import torch
from torch.utils.data import DataLoader

from dataset import SlakhBassDataset, make_collate_fn
from models import build_model, count_parameters
from tokenizer import (
    CHORD_N,
    DUR_BINS,
    RemiPlusTokenizer,
    VEL_DECODE,
    chord_pitch_classes,
    chord_root,
    transpose_chord,
)
from train import evaluate_loss


def score_bass_bars(bars: list[dict], bass_per_bar: list[list[tuple[int, int, int, int]]]) -> dict:
    """Compute musicality metrics for a sequence of generated (or real) bass bars."""
    chord_tone_dur = 0.0
    total_chord_dur = 0.0
    root_beat1_hits = 0
    root_beat1_total = 0
    band_match_notes = 0
    band_total_notes = 0

    kick_tp = 0
    kick_total = 0
    bass_onset_total = 0

    notes_per_bar = []
    pitches = []
    vels = []

    for bar, bass in zip(bars, bass_per_bar):
        notes_per_bar.append(len(bass))
        chord = bar["chord"]
        ct_pcs = chord_pitch_classes(chord)
        root = chord_root(chord)

        band_pcs = set()
        for role in ("guitar", "keys", "other"):
            for _, p, _, _ in bar[role]:
                band_pcs.add(p % 12)

        kick_positions = [pos for pos, d_role, _ in bar["drums"] if d_role == 0]
        bass_positions = [pos for pos, _, _, _ in bass]

        if kick_positions and bass_positions:
            kick_total += len(kick_positions)
            bass_onset_total += len(bass_positions)
            for kp in kick_positions:
                if any(abs(bp - kp) <= 1 for bp in bass_positions):
                    kick_tp += 1

        # Beat 1 root check
        if root is not None and bass:
            beat1_notes = [n for n in bass if n[0] <= 3]
            if beat1_notes:
                root_beat1_total += 1
                if (beat1_notes[0][1] % 12) == root:
                    root_beat1_hits += 1

        for pos, pitch, vb, db in bass:
            dur = float(DUR_BINS[db])
            pitches.append(pitch)
            vels.append(VEL_DECODE[vb])
            pc = pitch % 12
            if ct_pcs:
                total_chord_dur += dur
                if pc in ct_pcs:
                    chord_tone_dur += dur
            if band_pcs:
                band_total_notes += 1
                if pc in band_pcs:
                    band_match_notes += 1

    kick_recall = kick_tp / max(kick_total, 1)
    kick_prec = kick_tp / max(bass_onset_total, 1)
    kick_f1 = 2 * kick_prec * kick_recall / max(kick_prec + kick_recall, 1e-8)

    return {
        "chord_tone_pct": 100.0 * chord_tone_dur / max(total_chord_dur, 1.0),
        "root_beat1_pct": 100.0 * root_beat1_hits / max(root_beat1_total, 1),
        "band_pc_match_pct": 100.0 * band_match_notes / max(band_total_notes, 1),
        "kick_lock_recall_pct": 100.0 * kick_recall,
        "kick_lock_f1_pct": 100.0 * kick_f1,
        "notes_per_bar": float(np.mean(notes_per_bar)) if notes_per_bar else 0.0,
        "pitch_mean": float(np.mean(pitches)) if pitches else 0.0,
        "pitch_std": float(np.std(pitches)) if pitches else 0.0,
        "vel_mean": float(np.mean(vels)) if vels else 0.0,
    }


def select_rollout_excerpts(songs: list[dict], n_excerpts: int = 30, rollout_bars: int = 16) -> list[tuple[dict, int]]:
    """Select diverse test song excerpts with active drums, harmony, and bass."""
    cands = []
    for s in songs:
        bars = s["bars"]
        if len(bars) < rollout_bars + 8:
            continue
        # Scan for an energetic 16-bar window with chords, drums, and bass
        best_start = None
        best_score = -1.0
        for start in range(4, len(bars) - rollout_bars, 4):
            seg = bars[start : start + rollout_bars]
            n_bass = sum(1 for b in seg if len(b["bass"]) >= 2)
            n_drums = sum(1 for b in seg if any(d[1] == 0 for d in b["drums"]))
            n_chords = len({b["chord"] for b in seg if b["chord"] < CHORD_N})
            if n_bass >= 12 and n_drums >= 12 and n_chords >= 2:
                score = n_bass + n_drums + 2.0 * min(n_chords, 6)
                if score > best_score:
                    best_score = score
                    best_start = start
        if best_start is not None:
            cands.append((s, best_start))
    rng = random.Random(123)
    rng.shuffle(cands)
    return cands[:n_excerpts]


@torch.no_grad()
def rollout_excerpt(
    model: torch.nn.Module,
    tok: RemiPlusTokenizer,
    song: dict,
    start_bar: int,
    n_bars: int = 16,
    temperature: float = 0.80,
    top_p: float = 0.90,
) -> list[list[tuple[int, int, int, int]]]:
    """Autoregressively roll out n_bars of bass, feeding the model's own generated bass back."""
    model.eval()
    bars = song["bars"]
    # Seed initial 4-bar context with real band + real bass up to start_bar
    ctx_window = [copy.deepcopy(bars[i]) for i in range(start_bar - 4, start_bar)]
    generated_bars: list[list[tuple[int, int, int, int]]] = []

    for step in range(n_bars):
        real_bar = bars[start_bar + step]
        ctx_ids = tok.build_context(
            ctx_window,
            target_chord=real_bar["chord"],
            transpose=0,
            style="GENERAL",
            drop_bass_mode="none",
        )
        gen_toks = model.generate_bar(ctx_ids, tok, temperature=temperature, top_p=top_p)
        gen_bass = tok.decode_target_bass(gen_toks)
        generated_bars.append(gen_bass)

        # Advance window using real band + OUR generated bass!
        next_ctx_bar = {
            "drums": real_bar["drums"],
            "guitar": real_bar["guitar"],
            "keys": real_bar["keys"],
            "other": real_bar["other"],
            "chord": real_bar["chord"],
            "bass": gen_bass,
        }
        ctx_window = ctx_window[1:] + [next_ctx_bar]

    return generated_bars


@torch.no_grad()
def run_reactivity_probes(
    model: torch.nn.Module,
    tok: RemiPlusTokenizer,
    excerpts: list[tuple[dict, int]],
    n_probes: int = 50,
) -> dict:
    """Three causal intervention tests: Silence Drop, Chord Shift, Energy Build."""
    model.eval()
    rng = random.Random(77)

    # Gather probe windows (4 context bars + 1 target bar with valid chord & active band)
    windows = []
    for song, start in excerpts:
        bars = song["bars"]
        for offset in range(0, 12, 2):
            t = start + offset
            if t < 4 or t >= len(bars):
                continue
            if bars[t]["chord"] < CHORD_N and len(bars[t - 1]["drums"]) >= 4 and len(bars[t - 1]["bass"]) >= 2:
                windows.append((bars[t - 4 : t], bars[t]))
    rng.shuffle(windows)
    windows = windows[:n_probes]

    # 1. Silence drop probe
    normal_notes = []
    silent_notes = []
    # 2. Chord shift probe (+5 semitones on Bar-N chord ONLY)
    orig_root_hits = 0
    shifted_root_hits = 0
    shift_total = 0
    # 3. Energy build probe (sparse/quiet band vs dense/loud band)
    sparse_notes = []
    sparse_vels = []
    loud_notes = []
    loud_vels = []

    for ctx_bars, tgt_bar in windows:
        # Baseline normal generation (deterministic low-temp for clean intervention signal)
        ctx_normal = tok.build_context(ctx_bars, target_chord=tgt_bar["chord"])
        bass_normal = tok.decode_target_bass(model.generate_bar(ctx_normal, tok, temperature=0.5, top_p=0.9))
        normal_notes.append(len(bass_normal))

        # Intervention A: Mute band in last 2 bars + set target chord to N
        ctx_silent = copy.deepcopy(ctx_bars)
        for k in (-2, -1):
            ctx_silent[k]["drums"] = []
            ctx_silent[k]["guitar"] = []
            ctx_silent[k]["keys"] = []
            ctx_silent[k]["other"] = []
            ctx_silent[k]["chord"] = CHORD_N
        ctx_s_ids = tok.build_context(ctx_silent, target_chord=CHORD_N)
        bass_silent = tok.decode_target_bass(model.generate_bar(ctx_s_ids, tok, temperature=0.5, top_p=0.9))
        silent_notes.append(len(bass_silent))

        # Intervention B: Transpose ONLY Bar-N chord by +5 semitones
        orig_root = chord_root(tgt_bar["chord"])
        shifted_chord = transpose_chord(tgt_bar["chord"], 5)
        shifted_root = chord_root(shifted_chord)
        ctx_sh_ids = tok.build_context(ctx_bars, target_chord=shifted_chord)
        bass_shifted = tok.decode_target_bass(model.generate_bar(ctx_sh_ids, tok, temperature=0.5, top_p=0.9))
        if orig_root is not None and shifted_root is not None:
            shift_total += 1
            if bass_normal and (bass_normal[0][1] % 12) == orig_root:
                orig_root_hits += 1
            if bass_shifted and (bass_shifted[0][1] % 12) == shifted_root:
                shifted_root_hits += 1

        # Intervention C: Sparse/quiet band vs Dense/loud band (holding bass history neutral via dropout)
        ctx_sp = copy.deepcopy(ctx_bars)
        ctx_ld = copy.deepcopy(ctx_bars)
        for b in ctx_sp:
            b["drums"] = [(pos, r, 0) for pos, r, _ in b["drums"] if pos % 24 == 0]
            b["guitar"] = [(pos, p, 0, d) for pos, p, _, d in b["guitar"][:2]]
            b["keys"] = [(pos, p, 0, d) for pos, p, _, d in b["keys"][:2]]
            b["other"] = []
        for b in ctx_ld:
            # Driving 8th-note kick/snare/hat groove at FF velocity
            dense_drums = []
            for pos in range(0, 48, 6):
                dense_drums.append((pos, 3, 3))  # HHC FF
                if pos in (0, 6, 18, 24, 30, 42):
                    dense_drums.append((pos, 0, 3))  # KICK FF
                if pos in (12, 36):
                    dense_drums.append((pos, 1, 3))  # SNARE FF
            b["drums"] = sorted(dense_drums)
            b["guitar"] = [(pos, p, 3, d) for pos, p, _, d in b["guitar"]]
            b["keys"] = [(pos, p, 3, d) for pos, p, _, d in b["keys"]]

        b_sp = tok.decode_target_bass(
            model.generate_bar(tok.build_context(ctx_sp, tgt_bar["chord"], drop_bass_mode="all"), tok, temperature=0.5, top_p=0.9)
        )
        b_ld = tok.decode_target_bass(
            model.generate_bar(tok.build_context(ctx_ld, tgt_bar["chord"], drop_bass_mode="all"), tok, temperature=0.5, top_p=0.9)
        )
        sparse_notes.append(len(b_sp))
        loud_notes.append(len(b_ld))
        if b_sp:
            sparse_vels.append(float(np.mean([VEL_DECODE[x[2]] for x in b_sp])))
        if b_ld:
            loud_vels.append(float(np.mean([VEL_DECODE[x[2]] for x in b_ld])))

    mean_norm = float(np.mean(normal_notes))
    mean_sil = float(np.mean(silent_notes))
    silence_drop_pct = 100.0 * (mean_norm - mean_sil) / max(mean_norm, 1e-6)

    mean_sp = float(np.mean(sparse_notes))
    mean_ld = float(np.mean(loud_notes))

    return {
        "silence_normal_notes": mean_norm,
        "silence_muted_notes": mean_sil,
        "silence_drop_pct": silence_drop_pct,
        "chord_orig_root_pct": 100.0 * orig_root_hits / max(shift_total, 1),
        "chord_shift_follow_pct": 100.0 * shifted_root_hits / max(shift_total, 1),
        "energy_sparse_notes": mean_sp,
        "energy_loud_notes": mean_ld,
        "energy_density_ratio": mean_ld / max(mean_sp, 1e-6),
        "energy_vel_delta": (float(np.mean(loud_vels)) if loud_vels else 0.0) - (float(np.mean(sparse_vels)) if sparse_vels else 0.0),
    }


@torch.no_grad()
def benchmark_latency(model: torch.nn.Module, tok: RemiPlusTokenizer, sample_ctxs: list[list[int]], device_str: str) -> dict:
    dev = torch.device(device_str)
    m = copy.deepcopy(model).to(dev).eval()
    if dev.type == "cuda":
        m = m.to(torch.bfloat16)

    # Warmup
    for ctx in sample_ctxs[:3]:
        m.generate_bar(ctx, tok, temperature=0.8, top_p=0.9)
    if dev.type == "cuda":
        torch.cuda.synchronize()

    n_runs = 40 if dev.type == "cuda" else 15
    times_ms = []
    for i in range(n_runs):
        ctx = sample_ctxs[i % len(sample_ctxs)]
        t0 = time.perf_counter()
        m.generate_bar(ctx, tok, temperature=0.8, top_p=0.9)
        if dev.type == "cuda":
            torch.cuda.synchronize()
        times_ms.append((time.perf_counter() - t0) * 1000.0)

    return {
        "median_ms": float(np.median(times_ms)),
        "p95_ms": float(np.percentile(times_ms, 95)),
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", type=Path, default=Path("research/data/slakh_processed"))
    parser.add_argument("--runs-dir", type=Path, default=Path("research/runs"))
    parser.add_argument("--archs", nargs="+", default=["gpt_decoder", "encdec_crossattn", "compact_fast"])
    args = parser.parse_args()

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    use_amp = device.type == "cuda"
    tok = RemiPlusTokenizer()

    test_pkl = args.data_dir / "test.pkl"
    with open(test_pkl, "rb") as f:
        test_songs = pickle.load(f)

    excerpts = select_rollout_excerpts(test_songs, n_excerpts=30, rollout_bars=16)
    print(f"Selected {len(excerpts)} unseen test excerpts (16 bars each = {len(excerpts)*16} rollout bars)")

    # Real bassist ground-truth metrics on those exact 30 excerpts
    real_bars_flat = []
    real_bass_flat = []
    for s, st in excerpts:
        for b in s["bars"][st : st + 16]:
            real_bars_flat.append(b)
            real_bass_flat.append(b["bass"])
    real_metrics = score_bass_bars(real_bars_flat, real_bass_flat)

    # Sample contexts for latency benchmark
    sample_ctxs = [
        tok.build_context(s["bars"][st - 4 : st], s["bars"][st]["chord"])
        for s, st in excerpts[:20]
    ]

    results = {"real_bassist": real_metrics, "models": {}}

    for arch in args.archs:
        ckpt_path = args.runs_dir / arch / "best.pt"
        ckpt = torch.load(ckpt_path, map_location=device, weights_only=False)
        model = build_model(arch, tok.vocab_size).to(device)
        model.load_state_dict(ckpt["state_dict"])
        model.eval()
        n_params = count_parameters(model)
        collate = make_collate_fn(tok.pad_id, tok.role_ids["BASS"], model.arch_type)

        print(f"\n--- Evaluating {arch} ({n_params:,} params, best epoch {ckpt['epoch']}) ---")

        # 1. Test loss across 3 conditioning modes
        loss_results = {}
        for mode in ("test_chart", "test_ear", "test_nobass_hist"):
            ds = SlakhBassDataset(test_pkl, tok, mode=mode)
            loader = DataLoader(ds, batch_size=64, shuffle=False, num_workers=4, collate_fn=collate)
            loss_results[mode] = evaluate_loss(model, loader, device, use_amp)

        # 2. 16-bar autoregressive rollouts on 30 unseen test songs
        torch.manual_seed(42)
        gen_bars_flat = []
        gen_bass_flat = []
        for s, st in excerpts:
            gen_seq = rollout_excerpt(model, tok, s, st, n_bars=16, temperature=0.80, top_p=0.90)
            for b, gb in zip(s["bars"][st : st + 16], gen_seq):
                gen_bars_flat.append(b)
                gen_bass_flat.append(gb)
        rollout_metrics = score_bass_bars(gen_bars_flat, gen_bass_flat)

        # 3. Causal reactivity probes
        torch.manual_seed(42)
        probes = run_reactivity_probes(model, tok, excerpts, n_probes=50)

        # 4. Real-time single-bar latency (GPU & CPU)
        lat_gpu = benchmark_latency(model, tok, sample_ctxs, "cuda") if device.type == "cuda" else None
        lat_cpu = benchmark_latency(model, tok, sample_ctxs, "cpu")

        results["models"][arch] = {
            "n_params": n_params,
            "best_epoch": ckpt["epoch"],
            "test_losses": loss_results,
            "rollout_musicality": rollout_metrics,
            "reactivity": probes,
            "latency_gpu": lat_gpu,
            "latency_cpu": lat_cpu,
        }
        print(
            f"  Chart PPL={loss_results['test_chart']['ppl']:.2f} "
            f"(chg={loss_results['test_chart']['change_ppl']:.2f}, std={loss_results['test_chart']['steady_ppl']:.2f}) | "
            f"Ear PPL={loss_results['test_ear']['ppl']:.2f} | NoBassHist PPL={loss_results['test_nobass_hist']['ppl']:.2f}"
        )
        print(
            f"  Rollout: chord_tone={rollout_metrics['chord_tone_pct']:.1f}% | "
            f"root_b1={rollout_metrics['root_beat1_pct']:.1f}% | "
            f"kick_F1={rollout_metrics['kick_lock_f1_pct']:.1f}% | "
            f"notes/bar={rollout_metrics['notes_per_bar']:.2f}"
        )
        print(
            f"  Reactivity: silence_drop={probes['silence_drop_pct']:.1f}% | "
            f"chord_shift_follow={probes['chord_shift_follow_pct']:.1f}% | "
            f"energy_ratio={probes['energy_density_ratio']:.2f}x"
        )
        if lat_gpu:
            print(f"  Latency: GPU={lat_gpu['median_ms']:.1f}ms (p95 {lat_gpu['p95_ms']:.1f}ms) | CPU={lat_cpu['median_ms']:.1f}ms")

    out_path = args.runs_dir / "eval_comparison.json"
    with open(out_path, "w") as f:
        json.dump(results, f, indent=2)
    print(f"\nSaved full evaluation report to {out_path}")


if __name__ == "__main__":
    main()
