"""Phase 2 Multi-Genre Evaluation & Style-Steering WAV Demo Renderer.

Evaluates:
1. Per-genre held-out test perplexity (355 unseen-artist Lakh songs):
   - Style given vs Style hidden (<STYLE:GENERAL>) in both normal and cold-start modes
   - Full jamstate bandleader mode (Style + Energy + Movement)
2. Causal Style-Flip Probe on neutral test grooves:
   - Exact same backing track -> flip <STYLE:BLUES | FUNK | JAZZ | METAL | ROCK>
   - Compares density, off-beat/16th syncopation, unique pitches, non-root %, staccato %, register, velocity
   - Compares against real ground-truth Lakh genre fingerprints!
3. Phase 1/v2 retention checks: Energy 0->3 sweep, Silence-Drop probe, Chord-Shift probe.
4. Renders side-by-side Style-Flip WAV demos + a 16-bar Live Genre-Morph WAV demo using jamstate samples.
"""

from __future__ import annotations

import copy
import json
import pickle
import random
import sys
from collections import defaultdict
from pathlib import Path

import numpy as np
import soundfile as sf
import torch
from torch.utils.data import DataLoader

sys.path.append(str(Path(__file__).resolve().parent.parent / "bass_v2"))
sys.path.append(str(Path(__file__).resolve().parent.parent / "bass_mvp"))

from ctrl_models import ControllableEncDecBass, count_parameters  # noqa: E402
from ctrl_tokenizer import (  # noqa: E402
    CHORD_N,
    ControllableRemiTokenizer,
    DUR_BINS,
    ENERGY_AUTO,
    MOVEMENT_AUTO,
    VEL_DECODE,
    chord_root,
    compute_bar_energy,
    transpose_chord,
)
from evaluate import score_bass_bars, select_rollout_excerpts  # noqa: E402
from genre_dataset import GenreBassDataset, build_genre_context, make_genre_collate  # noqa: E402
from render_audio import JamstateSampler, SAMPLE_RATE, pick_diverse_demo_songs  # noqa: E402
from train_phase2 import eval_by_genre  # noqa: E402

JAM_STYLES = ["BLUES", "FUNK", "JAZZ", "METAL", "ROCK"]


def style_fingerprint(bars: list[dict], bass_bars: list[list[tuple[int, int, int, int]]]) -> dict:
    """Measure stylistic rhythmic & harmonic fingerprints of bass playing."""
    n_notes_list = []
    uniq_list = []
    offbeat_cnt = 0
    sixteenth_cnt = 0
    staccato_cnt = 0
    nonroot_cnt = 0
    root_checked = 0
    tot_notes = 0
    pitches = []
    vels = []

    for bar, bass in zip(bars, bass_bars):
        n_notes_list.append(len(bass))
        uniq_list.append(len({x[1] for x in bass}))
        r = chord_root(bar["chord"])
        for pos, pitch, vb, db in bass:
            tot_notes += 1
            pitches.append(pitch)
            vels.append(VEL_DECODE[vb])
            if pos % 12 != 0:
                offbeat_cnt += 1
            if pos % 6 != 0:
                sixteenth_cnt += 1
            if DUR_BINS[db] <= 6:
                staccato_cnt += 1
            if r is not None:
                root_checked += 1
                if (pitch % 12) != r:
                    nonroot_cnt += 1

    return {
        "notes_per_bar": round(float(np.mean(n_notes_list)), 2) if n_notes_list else 0.0,
        "unique_pitches": round(float(np.mean(uniq_list)), 2) if uniq_list else 0.0,
        "non_root_pct": round(100.0 * nonroot_cnt / max(root_checked, 1), 1),
        "offbeat_pct": round(100.0 * offbeat_cnt / max(tot_notes, 1), 1),
        "sixteenth_sync_pct": round(100.0 * sixteenth_cnt / max(tot_notes, 1), 1),
        "staccato_pct": round(100.0 * staccato_cnt / max(tot_notes, 1), 1),
        "pitch_mean": round(float(np.mean(pitches)), 2) if pitches else 0.0,
        "vel_mean": round(float(np.mean(vels)), 1) if vels else 0.0,
    }


@torch.no_grad()
def generate_bar_genre(
    model: ControllableEncDecBass,
    tok: ControllableRemiTokenizer,
    ctx_bars: list[dict],
    target_chord: int,
    style: str = "GENERAL",
    energy: int = ENERGY_AUTO,
    movement: int = MOVEMENT_AUTO,
    drop_bass_mode: str = "none",
    temp_pos: float = 0.70,
    temp_pitch: float = 0.95,
    cfg_scale: float = 1.0,
) -> list[tuple[int, int, int, int]]:
    src_ids, dec_prefix = build_genre_context(
        tok, ctx_bars, target_chord, style=style, energy=energy, movement=movement,
        drop_bass_mode=drop_bass_mode,
    )
    uncond_src = uncond_pref = None
    if cfg_scale > 1.001 and (style != "GENERAL" or energy != ENERGY_AUTO or movement != MOVEMENT_AUTO):
        uncond_src, uncond_pref = build_genre_context(
            tok, ctx_bars, target_chord, style="GENERAL", energy=ENERGY_AUTO, movement=MOVEMENT_AUTO,
            drop_bass_mode=drop_bass_mode,
        )
    toks = model.generate_bar(
        src_ids, dec_prefix, tok,
        temp_pos=temp_pos, temp_pitch=temp_pitch,
        uncond_src_ids=uncond_src, uncond_dec_prefix=uncond_pref, cfg_scale=cfg_scale,
    )
    return tok.decode_target_bass(toks)


@torch.no_grad()
def rollout_genre(
    model: ControllableEncDecBass,
    tok: ControllableRemiTokenizer,
    song: dict,
    start_bar: int,
    style_schedule: list[str],
    energy_schedule: list[int] | None = None,
    movement_schedule: list[int] | None = None,
    cfg_scale: float = 2.0,
    cold_start_on_style_change: bool = True,
) -> list[list[tuple[int, int, int, int]]]:
    """Autoregressive multi-bar rollout with optional style changes mid-song.

    When cold_start_on_style_change is True, drops past bass history on the first bar of a
    new style (and bar 0) so the bassist immediately adopts the new genre instead of clinging
    to the seed song's old bass groove!
    """
    n_bars = len(style_schedule)
    if energy_schedule is None:
        energy_schedule = [ENERGY_AUTO] * n_bars
    if movement_schedule is None:
        movement_schedule = [MOVEMENT_AUTO] * n_bars

    bars = song["bars"]
    ctx_window = [copy.deepcopy(bars[i]) for i in range(start_bar - 4, start_bar)]
    out: list[list[tuple[int, int, int, int]]] = []
    prev_style = None

    for step in range(n_bars):
        real_bar = bars[start_bar + step]
        st = style_schedule[step]
        if cold_start_on_style_change and st != prev_style:
            # Wipe bass history in context when switching styles so the new style takes over immediately
            for b in ctx_window:
                b["bass"] = []
            prev_style = st

        gen_bass = generate_bar_genre(
            model, tok, ctx_window, real_bar["chord"],
            style=st, energy=energy_schedule[step], movement=movement_schedule[step],
            temp_pos=0.70, temp_pitch=0.95, cfg_scale=cfg_scale,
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


def main() -> None:
    lakh_dir = Path("research/data/lakh_processed")
    slakh_dir = Path("research/data/slakh_processed")
    run_dir = Path("research/runs/encdec_phase2_genres")
    demos_dir = Path("research/demos_phase2")
    demos_dir.mkdir(parents=True, exist_ok=True)

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    use_amp = device.type == "cuda"
    tok = ControllableRemiTokenizer()

    ckpt = torch.load(run_dir / "best.pt", map_location=device, weights_only=False)
    model = ControllableEncDecBass(tok.vocab_size).to(device)
    model.load_state_dict(ckpt["state_dict"])
    model.eval()
    n_params = count_parameters(model)
    print(f"Loaded encdec_phase2_genres ({n_params:,} params, best epoch {ckpt['epoch']})")

    # 1. Per-genre held-out test perplexity (355 unseen-artist Lakh songs)
    test_pkl = lakh_dir / "test.pkl"
    collate = make_genre_collate(tok.pad_id)
    ppl_results = {}
    for mode in ("val_styled_auto", "val_general_auto", "val_styled_nobass", "val_general_nobass", "val_styled_ctrl"):
        ds = GenreBassDataset(test_pkl, tok, mode=mode)
        loader = DataLoader(ds, batch_size=64, shuffle=False, num_workers=4, collate_fn=collate)
        ppl_results[mode] = eval_by_genre(model, loader, device, use_amp)

    # 2. Ground-truth real genre fingerprints on unseen Lakh test songs
    with open(test_pkl, "rb") as f:
        lakh_test_songs = pickle.load(f)
    gt_bars = defaultdict(list)
    gt_bass = defaultdict(list)
    for s in lakh_test_songs:
        st = s["style"]
        for b in s["bars"]:
            if b["bass"]:
                gt_bars[st].append(b)
                gt_bass[st].append(b["bass"])
    real_genre_fp = {g: style_fingerprint(gt_bars[g], gt_bass[g]) for g in JAM_STYLES}

    # 3. Causal Style-Flip Probe on neutral Slakh test excerpts (15 excerpts x 8 bars = 120 bars per style!)
    with open(slakh_dir / "test.pkl", "rb") as f:
        slakh_test_songs = pickle.load(f)
    slakh_excerpts = select_rollout_excerpts(slakh_test_songs, n_excerpts=15, rollout_bars=16)

    ai_style_fp = {}
    ai_style_musicality = {}
    for st in JAM_STYLES:
        torch.manual_seed(500)
        bars_flat, bass_flat = [], []
        for s, start in slakh_excerpts:
            gb = rollout_genre(model, tok, s, start, style_schedule=[st] * 8, cfg_scale=2.0)
            for b, b_gen in zip(s["bars"][start : start + 8], gb):
                bars_flat.append(b)
                bass_flat.append(b_gen)
        ai_style_fp[st] = style_fingerprint(bars_flat, bass_flat)
        ai_style_musicality[st] = score_bass_bars(bars_flat, bass_flat)

    # 4. Retention check: Energy 0->3 sweep + Silence-Drop + Chord-Shift on Slakh test windows
    rng = random.Random(77)
    probe_windows = []
    for s, start in slakh_excerpts:
        bars = s["bars"]
        for off in range(0, 12, 2):
            t = start + off
            if t >= 4 and t < len(bars) and bars[t]["chord"] < CHORD_N and len(bars[t - 1]["drums"]) >= 4 and len(bars[t - 1]["bass"]) >= 2:
                probe_windows.append((bars[t - 4 : t], bars[t]))
    rng.shuffle(probe_windows)
    probe_windows = probe_windows[:50]

    energy_sweep = {}
    for e_lvl in range(4):
        torch.manual_seed(10 + e_lvl)
        n_list, acc = [], 0
        for ctx_bars, tgt_bar in probe_windows:
            bass = generate_bar_genre(model, tok, ctx_bars, tgt_bar["chord"], style="ROCK", energy=e_lvl, cfg_scale=1.4)
            n_list.append(len(bass))
            if compute_bar_energy(bass) == e_lvl:
                acc += 1
        energy_sweep[str(e_lvl)] = {"avg_notes_per_bar": round(float(np.mean(n_list)), 2), "acc_pct": round(100.0 * acc / len(probe_windows), 1)}

    torch.manual_seed(42)
    norm_n, sil_n, shift_ok, shift_tot = [], [], 0, 0
    for ctx_bars, tgt_bar in probe_windows:
        bn = generate_bar_genre(model, tok, ctx_bars, tgt_bar["chord"], style="GENERAL", temp_pos=0.5, temp_pitch=0.7)
        norm_n.append(len(bn))
        ctx_s = copy.deepcopy(ctx_bars)
        for k in (-2, -1):
            ctx_s[k]["drums"] = []
            ctx_s[k]["guitar"] = []
            ctx_s[k]["keys"] = []
            ctx_s[k]["other"] = []
            ctx_s[k]["chord"] = CHORD_N
        bs = generate_bar_genre(model, tok, ctx_s, CHORD_N, style="GENERAL", temp_pos=0.5, temp_pitch=0.7)
        sil_n.append(len(bs))
        ch5 = transpose_chord(tgt_bar["chord"], 5)
        r5 = chord_root(ch5)
        bsh = generate_bar_genre(model, tok, ctx_bars, ch5, style="GENERAL", temp_pos=0.5, temp_pitch=0.7)
        if r5 is not None:
            shift_tot += 1
            if bsh and (bsh[0][1] % 12) == r5:
                shift_ok += 1

    retention = {
        "energy_sweep": energy_sweep,
        "silence_drop_pct": round(100.0 * (float(np.mean(norm_n)) - float(np.mean(sil_n))) / max(float(np.mean(norm_n)), 1e-6), 1),
        "chord_shift_follow_pct": round(100.0 * shift_ok / max(shift_tot, 1), 1),
    }

    eval_out = {
        "n_params": n_params,
        "best_epoch": ckpt["epoch"],
        "test_ppl": ppl_results,
        "real_genre_fingerprints": real_genre_fp,
        "ai_style_flip_fingerprints": ai_style_fp,
        "ai_style_flip_musicality": ai_style_musicality,
        "v2_retention": retention,
    }
    with open(run_dir / "eval_phase2.json", "w") as f:
        json.dump(eval_out, f, indent=2)

    print("\n=== Phase 2 Multi-Genre Test Summary ===")
    print(
        f"  Overall Test PPL: styled={ppl_results['val_styled_auto']['ppl']:.2f} vs general={ppl_results['val_general_auto']['ppl']:.2f} | "
        f"cold-start styled={ppl_results['val_styled_nobass']['ppl']:.2f} vs general={ppl_results['val_general_nobass']['ppl']:.2f} | "
        f"full-ctrl={ppl_results['val_styled_ctrl']['ppl']:.2f}"
    )
    print("\n  Cold-Start Per-Genre PPL (Styled vs General -> Style Gain):")
    for g in sorted(ppl_results["val_styled_nobass"]["by_genre"].keys()):
        ps = ppl_results["val_styled_nobass"]["by_genre"][g]["ppl"]
        pg = ppl_results["val_general_nobass"]["by_genre"][g]["ppl"]
        print(f"    {g:6s}: styled={ps:.2f} vs general={pg:.2f} (delta={ps - pg:+.2f})")

    print("\n  Style-Flip Probe on Identical Neutral Backing Tracks (AI vs Real Genre Ground Truth):")
    for st in JAM_STYLES:
        a = ai_style_fp[st]
        r = real_genre_fp[st]
        print(
            f"    {st:6s} | AI: {a['notes_per_bar']:4.2f} n/b, {a['unique_pitches']:4.2f} uniq, "
            f"{a['non_root_pct']:4.1f}% non-root, {a['sixteenth_sync_pct']:4.1f}% 16th-sync, vel={a['vel_mean']:5.1f} | "
            f"Real: {r['notes_per_bar']:4.2f} n/b, {r['unique_pitches']:4.2f} uniq, "
            f"{r['non_root_pct']:4.1f}% non-root, {r['sixteenth_sync_pct']:4.1f}% 16th-sync, vel={r['vel_mean']:5.1f}"
        )

    print(f"\n  v2 Retention: silence_drop={retention['silence_drop_pct']}% | chord_shift={retention['chord_shift_follow_pct']}% | energy={energy_sweep}")

    # 5. Render Style-Steering Audio Demos!
    sampler = JamstateSampler()
    picks = pick_diverse_demo_songs(slakh_test_songs, rollout_bars=16)
    mid_song, mid_st, _ = picks[1]   # Track01936, 100 BPM
    fast_song, fast_st, _ = picks[2] # Track02005, 126 BPM

    demos_manifest = {}

    # Demo A: 5 Side-by-Side Genre Takes on Track01936 (100 BPM) — SAME backing band, SAME bass tone!
    mid_seg = mid_song["bars"][mid_st : mid_st + 16]
    for st in JAM_STYLES:
        torch.manual_seed(700)
        gb = rollout_genre(model, tok, mid_song, mid_st, style_schedule=[st] * 16, cfg_scale=2.2)
        p = demos_dir / f"phase2_style_{st}_{mid_song['song_id']}.wav"
        sf.write(p, sampler.render_bars(mid_seg, gb, mid_song["bpm"]), SAMPLE_RATE, subtype="PCM_16")
        demos_manifest[f"mid_{st}"] = {
            "path": str(p.resolve()),
            "song_id": mid_song["song_id"],
            "bpm": round(mid_song["bpm"], 1),
            "fingerprint": style_fingerprint(mid_seg, gb),
        }

    # Demo B: 16-Bar Live Mid-Song Genre Morph (BLUES -> FUNK -> JAZZ -> METAL, 4 bars each) on Track01936!
    torch.manual_seed(777)
    morph_sched = ["BLUES"]*4 + ["FUNK"]*4 + ["JAZZ"]*4 + ["METAL"]*4
    morph_bass = rollout_genre(model, tok, mid_song, mid_st, style_schedule=morph_sched, cfg_scale=2.2)
    morph_path = demos_dir / f"phase2_genre_morph_BLUES_FUNK_JAZZ_METAL_{mid_song['song_id']}.wav"
    sf.write(morph_path, sampler.render_bars(mid_seg, morph_bass, mid_song["bpm"]), SAMPLE_RATE, subtype="PCM_16")
    demos_manifest["mid_genre_morph"] = {
        "path": str(morph_path.resolve()),
        "song_id": mid_song["song_id"],
        "bpm": round(mid_song["bpm"], 1),
        "blocks": [
            {"style": s_name, "fp": style_fingerprint(mid_seg[i : i + 4], morph_bass[i : i + 4])}
            for i, s_name in [(0, "BLUES"), (4, "FUNK"), (8, "JAZZ"), (12, "METAL")]
        ],
    }

    # Demo C: Upbeat Track02005 (126 BPM) — JAZZ vs FUNK vs METAL!
    fast_seg = fast_song["bars"][fast_st : fast_st + 16]
    for st in ("JAZZ", "FUNK", "METAL"):
        torch.manual_seed(800)
        gb = rollout_genre(model, tok, fast_song, fast_st, style_schedule=[st] * 16, cfg_scale=2.2)
        p = demos_dir / f"phase2_upbeat_{st}_{fast_song['song_id']}.wav"
        sf.write(p, sampler.render_bars(fast_seg, gb, fast_song["bpm"]), SAMPLE_RATE, subtype="PCM_16")
        demos_manifest[f"upbeat_{st}"] = {
            "path": str(p.resolve()),
            "song_id": fast_song["song_id"],
            "bpm": round(fast_song["bpm"], 1),
            "fingerprint": style_fingerprint(fast_seg, gb),
        }

    with open(demos_dir / "demos_phase2_manifest.json", "w") as f:
        json.dump(demos_manifest, f, indent=2)
    print("\nRendered Phase 2 genre-steering demos ->", demos_dir)


if __name__ == "__main__":
    main()
