"""Evaluate v2 controllable EncDec bass model and render Energy Ramp & Movement WAV demos."""

from __future__ import annotations

import copy
import json
import pickle
import random
import sys
import time
from pathlib import Path

import numpy as np
import soundfile as sf
import torch
from torch.utils.data import DataLoader

sys.path.append(str(Path(__file__).resolve().parent.parent / "bass_mvp"))
from evaluate import score_bass_bars, select_rollout_excerpts  # noqa: E402
from render_audio import JamstateSampler, SAMPLE_RATE, pick_diverse_demo_songs  # noqa: E402

from ctrl_dataset import ControllableBassDataset, make_encdec_collate
from ctrl_models import ControllableEncDecBass, count_parameters
from ctrl_tokenizer import (
    CHORD_N,
    ControllableRemiTokenizer,
    ENERGY_AUTO,
    MOVEMENT_AUTO,
    VEL_DECODE,
    chord_root,
    compute_bar_energy,
    compute_bar_movement,
    transpose_chord,
)
from train import evaluate_loss


@torch.no_grad()
def generate_bar_ctrl(
    model: ControllableEncDecBass,
    tok: ControllableRemiTokenizer,
    ctx_bars: list[dict],
    target_chord: int,
    energy: int = ENERGY_AUTO,
    movement: int = MOVEMENT_AUTO,
    temp_pos: float = 0.65,
    temp_pitch: float = 0.95,
    cfg_scale: float = 1.0,
) -> list[tuple[int, int, int, int]]:
    src_ids, dec_prefix = tok.build_context(
        ctx_bars, target_chord=target_chord, energy=energy, movement=movement
    )
    uncond_src = uncond_pref = None
    if cfg_scale > 1.001 and (energy != ENERGY_AUTO or movement != MOVEMENT_AUTO):
        uncond_src, uncond_pref = tok.build_context(
            ctx_bars, target_chord=target_chord, energy=ENERGY_AUTO, movement=MOVEMENT_AUTO
        )
    toks = model.generate_bar(
        src_ids, dec_prefix, tok,
        temp_pos=temp_pos, temp_pitch=temp_pitch,
        uncond_src_ids=uncond_src, uncond_dec_prefix=uncond_pref, cfg_scale=cfg_scale,
    )
    return tok.decode_target_bass(toks)


@torch.no_grad()
def rollout_scheduled(
    model: ControllableEncDecBass,
    tok: ControllableRemiTokenizer,
    song: dict,
    start_bar: int,
    energy_schedule: list[int],
    movement_schedule: list[int],
    temp_pos: float = 0.65,
    temp_pitch: float = 0.95,
    cfg_scale: float = 1.35,
) -> list[list[tuple[int, int, int, int]]]:
    bars = song["bars"]
    ctx_window = [copy.deepcopy(bars[i]) for i in range(start_bar - 4, start_bar)]
    out: list[list[tuple[int, int, int, int]]] = []
    for step, (e_lvl, m_lvl) in enumerate(zip(energy_schedule, movement_schedule)):
        real_bar = bars[start_bar + step]
        gen_bass = generate_bar_ctrl(
            model, tok, ctx_window, real_bar["chord"],
            energy=e_lvl, movement=m_lvl,
            temp_pos=temp_pos, temp_pitch=temp_pitch, cfg_scale=cfg_scale,
        )
        out.append(gen_bass)
        ctx_window = ctx_window[1:] + [{
            "drums": real_bar["drums"],
            "guitar": real_bar["guitar"],
            "keys": real_bar["keys"],
            "other": real_bar["other"],
            "chord": real_bar["chord"],
            "bass": gen_bass,
        }]
    return out


@torch.no_grad()
def benchmark_latency(model: ControllableEncDecBass, tok: ControllableRemiTokenizer, sample_inputs: list[tuple[list[int], list[int]]], device_str: str) -> dict:
    dev = torch.device(device_str)
    m = copy.deepcopy(model).to(dev).eval()
    if dev.type == "cuda":
        m = m.to(torch.bfloat16)
    for src, pref in sample_inputs[:3]:
        m.generate_bar(src, pref, tok)
    if dev.type == "cuda":
        torch.cuda.synchronize()
    n_runs = 40 if dev.type == "cuda" else 20
    times = []
    for i in range(n_runs):
        src, pref = sample_inputs[i % len(sample_inputs)]
        t0 = time.perf_counter()
        m.generate_bar(src, pref, tok)
        if dev.type == "cuda":
            torch.cuda.synchronize()
        times.append((time.perf_counter() - t0) * 1000.0)
    return {"median_ms": float(np.median(times)), "p95_ms": float(np.percentile(times, 95))}


def main() -> None:
    data_dir = Path("research/data/slakh_processed")
    run_dir = Path("research/runs/encdec_v2_ctrl")
    demos_dir = Path("research/demos_v2")
    demos_dir.mkdir(parents=True, exist_ok=True)

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    use_amp = device.type == "cuda"
    tok = ControllableRemiTokenizer()

    ckpt = torch.load(run_dir / "best.pt", map_location=device, weights_only=False)
    model = ControllableEncDecBass(tok.vocab_size).to(device)
    model.load_state_dict(ckpt["state_dict"])
    model.eval()
    n_params = count_parameters(model)
    print(f"Loaded encdec_v2_ctrl ({n_params:,} params, best epoch {ckpt['epoch']})")

    test_pkl = data_dir / "test.pkl"
    with open(test_pkl, "rb") as f:
        test_songs = pickle.load(f)

    # 1. Test perplexities
    collate = make_encdec_collate(tok.pad_id)
    loss_metrics = {}
    for mode in ("val_controlled", "val_auto", "test_ear"):
        ds = ControllableBassDataset(test_pkl, tok, mode=mode)
        loader = DataLoader(ds, batch_size=64, shuffle=False, num_workers=4, collate_fn=collate)
        loss_metrics[mode] = evaluate_loss(model, loader, device, use_amp)

    # 2. 16-bar organic rollout musicality (split-temp vs v1!)
    excerpts = select_rollout_excerpts(test_songs, n_excerpts=30, rollout_bars=16)
    torch.manual_seed(42)
    gen_bars_flat, gen_bass_flat = [], []
    for s, st in excerpts:
        gb = rollout_scheduled(
            model, tok, s, st,
            energy_schedule=[ENERGY_AUTO] * 16,
            movement_schedule=[MOVEMENT_AUTO] * 16,
            temp_pos=0.65, temp_pitch=0.95, cfg_scale=1.0,
        )
        for b, b_gen in zip(s["bars"][st : st + 16], gb):
            gen_bars_flat.append(b)
            gen_bass_flat.append(b_gen)
    rollout_auto = score_bass_bars(gen_bars_flat, gen_bass_flat)

    # 3. Direct Controllability Sweep: ENERGY 0..3 & MOVEMENT 0..2 on 60 unseen windows
    rng = random.Random(77)
    probe_windows = []
    for s, st in excerpts:
        bars = s["bars"]
        for off in range(0, 12, 2):
            t = st + off
            if t >= 4 and t < len(bars) and bars[t]["chord"] < CHORD_N and len(bars[t - 1]["drums"]) >= 4 and len(bars[t - 1]["bass"]) >= 2:
                probe_windows.append((bars[t - 4 : t], bars[t]))
    rng.shuffle(probe_windows)
    probe_windows = probe_windows[:60]

    energy_sweep = {}
    for e_lvl in range(4):
        torch.manual_seed(10 + e_lvl)
        notes_list, vels_list, match_cnt = [], [], 0
        for ctx_bars, tgt_bar in probe_windows:
            bass = generate_bar_ctrl(
                model, tok, ctx_bars, tgt_bar["chord"],
                energy=e_lvl, movement=MOVEMENT_AUTO,
                temp_pos=0.65, temp_pitch=0.90, cfg_scale=1.35,
            )
            notes_list.append(len(bass))
            if bass:
                vels_list.append(float(np.mean([VEL_DECODE[x[2]] for x in bass])))
            if compute_bar_energy(bass) == e_lvl:
                match_cnt += 1
        energy_sweep[str(e_lvl)] = {
            "avg_notes_per_bar": float(np.mean(notes_list)),
            "avg_vel": float(np.mean(vels_list)) if vels_list else 0.0,
            "exact_bucket_acc_pct": 100.0 * match_cnt / len(probe_windows),
        }

    movement_sweep = {}
    for m_lvl in range(3):
        torch.manual_seed(20 + m_lvl)
        uniq_list, nonroot_list, match_cnt = [], [], 0
        for ctx_bars, tgt_bar in probe_windows:
            bass = generate_bar_ctrl(
                model, tok, ctx_bars, tgt_bar["chord"],
                energy=2, movement=m_lvl,
                temp_pos=0.65, temp_pitch=0.95, cfg_scale=1.35,
            )
            uniq_list.append(len({x[1] for x in bass}))
            r = chord_root(tgt_bar["chord"])
            if bass and r is not None:
                nonroot_list.append(100.0 * sum(1 for x in bass if (x[1] % 12) != r) / len(bass))
            if compute_bar_movement(bass) == m_lvl:
                match_cnt += 1
        movement_sweep[str(m_lvl)] = {
            "avg_unique_pitches": float(np.mean(uniq_list)),
            "non_root_pct": float(np.mean(nonroot_list)) if nonroot_list else 0.0,
            "exact_bucket_acc_pct": 100.0 * match_cnt / len(probe_windows),
        }

    # 4. Silence-Drop & Chord-Shift Probes (with AUTO controls -> pure organic listening!)
    torch.manual_seed(42)
    norm_n, sil_n, orig_r, shift_r, sh_tot = [], [], 0, 0, 0
    for ctx_bars, tgt_bar in probe_windows[:50]:
        b_norm = generate_bar_ctrl(model, tok, ctx_bars, tgt_bar["chord"], ENERGY_AUTO, MOVEMENT_AUTO, 0.5, 0.7, 1.0)
        norm_n.append(len(b_norm))

        ctx_sil = copy.deepcopy(ctx_bars)
        for k in (-2, -1):
            ctx_sil[k]["drums"] = []
            ctx_sil[k]["guitar"] = []
            ctx_sil[k]["keys"] = []
            ctx_sil[k]["other"] = []
            ctx_sil[k]["chord"] = CHORD_N
        b_sil = generate_bar_ctrl(model, tok, ctx_sil, CHORD_N, ENERGY_AUTO, MOVEMENT_AUTO, 0.5, 0.7, 1.0)
        sil_n.append(len(b_sil))

        r0 = chord_root(tgt_bar["chord"])
        ch5 = transpose_chord(tgt_bar["chord"], 5)
        r5 = chord_root(ch5)
        b_sh = generate_bar_ctrl(model, tok, ctx_bars, ch5, ENERGY_AUTO, MOVEMENT_AUTO, 0.5, 0.7, 1.0)
        if r0 is not None and r5 is not None:
            sh_tot += 1
            if b_norm and (b_norm[0][1] % 12) == r0:
                orig_r += 1
            if b_sh and (b_sh[0][1] % 12) == r5:
                shift_r += 1

    probes = {
        "silence_normal_notes": float(np.mean(norm_n)),
        "silence_muted_notes": float(np.mean(sil_n)),
        "silence_drop_pct": 100.0 * (float(np.mean(norm_n)) - float(np.mean(sil_n))) / max(float(np.mean(norm_n)), 1e-6),
        "chord_orig_root_pct": 100.0 * orig_r / max(sh_tot, 1),
        "chord_shift_follow_pct": 100.0 * shift_r / max(sh_tot, 1),
    }

    # 5. Latency (GPU & CPU)
    sample_inputs = [
        tok.build_context(s["bars"][st - 4 : st], s["bars"][st]["chord"], energy=2, movement=1)
        for s, st in excerpts[:20]
    ]
    lat_gpu = benchmark_latency(model, tok, sample_inputs, "cuda") if device.type == "cuda" else None
    lat_cpu = benchmark_latency(model, tok, sample_inputs, "cpu")

    eval_out = {
        "n_params": n_params,
        "best_epoch": ckpt["epoch"],
        "test_losses": loss_metrics,
        "rollout_auto": rollout_auto,
        "energy_sweep": energy_sweep,
        "movement_sweep": movement_sweep,
        "probes": probes,
        "latency_gpu": lat_gpu,
        "latency_cpu": lat_cpu,
    }
    with open(run_dir / "eval_v2.json", "w") as f:
        json.dump(eval_out, f, indent=2)

    print("\n=== v2 Controllable EncDec Summary ===")
    print(f"  PPL: controlled={loss_metrics['val_controlled']['ppl']:.2f} | auto={loss_metrics['val_auto']['ppl']:.2f} | ear={loss_metrics['test_ear']['ppl']:.2f}")
    print(f"  Organic Rollout (split-temp): chord_tone={rollout_auto['chord_tone_pct']:.1f}% | root_b1={rollout_auto['root_beat1_pct']:.1f}% | kick_F1={rollout_auto['kick_lock_f1_pct']:.1f}% | notes/bar={rollout_auto['notes_per_bar']:.2f} | pitch_std={rollout_auto['pitch_std']:.2f}")
    print("  Energy Sweep (0 -> 3): " + " | ".join(f"E{k}: {v['avg_notes_per_bar']:.2f} n/b (acc {v['exact_bucket_acc_pct']:.0f}%)" for k, v in energy_sweep.items()))
    print("  Movement Sweep (0 -> 2): " + " | ".join(f"M{k}: {v['avg_unique_pitches']:.2f} uniq, {v['non_root_pct']:.0f}% non-root (acc {v['exact_bucket_acc_pct']:.0f}%)" for k, v in movement_sweep.items()))
    print(f"  Probes (AUTO): silence_drop={probes['silence_drop_pct']:.1f}% ({probes['silence_normal_notes']:.2f} -> {probes['silence_muted_notes']:.2f}) | chord_shift_follow={probes['chord_shift_follow_pct']:.1f}%")
    if lat_gpu:
        print(f"  Latency: GPU={lat_gpu['median_ms']:.1f}ms (p95 {lat_gpu['p95_ms']:.1f}ms) | CPU={lat_cpu['median_ms']:.1f}ms")

    # 6. Render Audio Demos!
    sampler = JamstateSampler()
    picks = pick_diverse_demo_songs(test_songs, rollout_bars=16)
    slow_song, slow_st, _ = picks[0]
    mid_song, mid_st, _ = picks[1]
    fast_song, fast_st, _ = picks[2]

    demo_files = {}

    # A. 16-bar Energy Ramp (0 -> 1 -> 2 -> 3, 4 bars each) on Mid-Tempo Track01936 (100 BPM)
    torch.manual_seed(202)
    ramp_e = [0]*4 + [1]*4 + [2]*4 + [3]*4
    ramp_m = [0]*4 + [1]*4 + [1]*4 + [2]*4
    ramp_bass = rollout_scheduled(model, tok, mid_song, mid_st, ramp_e, ramp_m, temp_pos=0.65, temp_pitch=0.95, cfg_scale=1.4)
    ramp_seg = mid_song["bars"][mid_st : mid_st + 16]
    ramp_path = demos_dir / f"v2_energy_ramp_0to3_{mid_song['song_id']}.wav"
    sf.write(ramp_path, sampler.render_bars(ramp_seg, ramp_bass, mid_song["bpm"]), SAMPLE_RATE, subtype="PCM_16")
    demo_files["energy_ramp_0to3"] = {
        "path": str(ramp_path.resolve()),
        "song_id": mid_song["song_id"],
        "bpm": round(mid_song["bpm"], 1),
        "notes_per_4bar_block": [
            round(float(np.mean([len(b) for b in ramp_bass[i : i + 4]])), 2) for i in range(0, 16, 4)
        ],
    }

    # B. Movement Comparison (Anchor M0 vs Fifths M1 vs Walking/Fills M2) on Slow Groove Track01948 (73 BPM)
    slow_seg = slow_song["bars"][slow_st : slow_st + 16]
    for m_lvl, m_name in [(0, "anchor_M0"), (1, "groove_M1"), (2, "walking_M2")]:
        torch.manual_seed(301)
        mb = rollout_scheduled(model, tok, slow_song, slow_st, [2]*16, [m_lvl]*16, temp_pos=0.65, temp_pitch=0.95, cfg_scale=1.4)
        p = demos_dir / f"v2_movement_{m_name}_{slow_song['song_id']}.wav"
        sf.write(p, sampler.render_bars(slow_seg, mb, slow_song["bpm"]), SAMPLE_RATE, subtype="PCM_16")
        demo_files[f"movement_{m_name}"] = {
            "path": str(p.resolve()),
            "song_id": slow_song["song_id"],
            "bpm": round(slow_song["bpm"], 1),
            "avg_notes_per_bar": round(float(np.mean([len(b) for b in mb])), 2),
            "avg_unique_pitches_per_bar": round(float(np.mean([len({x[1] for x in b}) for b in mb])), 2),
        }

    # C. Energy Extremes on Upbeat Drive Track02005 (126 BPM): Laid-Back E1 vs Driving E3 + Organic AUTO
    fast_seg = fast_song["bars"][fast_st : fast_st + 16]
    for tag, e_val, m_val, cfg in [
        ("laidback_E1", 1, 1, 1.4),
        ("driving_E3", 3, 2, 1.4),
        ("organic_AUTO", ENERGY_AUTO, MOVEMENT_AUTO, 1.0),
    ]:
        torch.manual_seed(401)
        fb = rollout_scheduled(model, tok, fast_song, fast_st, [e_val]*16, [m_val]*16, temp_pos=0.65, temp_pitch=0.95, cfg_scale=cfg)
        p = demos_dir / f"v2_upbeat_{tag}_{fast_song['song_id']}.wav"
        sf.write(p, sampler.render_bars(fast_seg, fb, fast_song["bpm"]), SAMPLE_RATE, subtype="PCM_16")
        demo_files[f"upbeat_{tag}"] = {
            "path": str(p.resolve()),
            "song_id": fast_song["song_id"],
            "bpm": round(fast_song["bpm"], 1),
            "avg_notes_per_bar": round(float(np.mean([len(b) for b in fb])), 2),
            "avg_unique_pitches_per_bar": round(float(np.mean([len({x[1] for x in b}) for b in fb])), 2),
        }

    with open(demos_dir / "demos_v2_manifest.json", "w") as f:
        json.dump(demo_files, f, indent=2)
    print("\nRendered v2 demos ->", demos_dir)
    for k, v in demo_files.items():
        print(f"  {k}: {v}")


if __name__ == "__main__":
    main()
