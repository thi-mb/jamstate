"""Render side-by-side WAV audio demos using jamstate's built-in Ogg instrument samples.

Generates 16-bar autoregressive rollouts on diverse held-out Slakh2100 test songs for:
- Real Bassist (ground truth)
- gpt_decoder
- encdec_crossattn
- compact_fast

All 4 WAVs per song share the exact same backing band, tempo, and bar alignment for crisp A/B listening.
"""

from __future__ import annotations

import argparse
import json
import pickle
from pathlib import Path

import numpy as np
import soundfile as sf
import torch

from evaluate import rollout_excerpt, score_bass_bars
from models import build_model
from tokenizer import (
    CHORD_N,
    DUR_BINS,
    RemiPlusTokenizer,
    TICKS_PER_BAR,
    TICKS_PER_BEAT,
    VEL_DECODE,
    drum_role_to_gm,
)

SAMPLE_RATE = 48000


class JamstateSampler:
    """Lightweight offline renderer powered by jamstate's web/public/samples/."""

    def __init__(self, samples_dir: Path = Path("web/public/samples")) -> None:
        self.samples_dir = samples_dir
        with open(samples_dir / "manifest.json", "r") as f:
            self.manifest = json.load(f)["instruments"]
        self._cache: dict[str, np.ndarray] = {}

    def _load_ogg(self, rel_path: str) -> np.ndarray:
        if rel_path not in self._cache:
            data, sr = sf.read(self.samples_dir / rel_path, dtype="float32", always_2d=False)
            if data.ndim == 2:
                data = data.mean(axis=1)
            if sr != SAMPLE_RATE:
                # Linear resample to 48kHz
                n_out = int(round(len(data) * SAMPLE_RATE / sr))
                xp = np.linspace(0.0, len(data) - 1, n_out, dtype=np.float32)
                data = np.interp(xp, np.arange(len(data), dtype=np.float32), data).astype(np.float32)
            self._cache[rel_path] = data
        return self._cache[rel_path]

    def _pick_zone(self, inst_id: str, key: int, vel: int) -> tuple[np.ndarray, int, float]:
        info = self.manifest[inst_id]
        zones = info["zones"]
        # Pick closest key, then closest velocity layer
        best = min(zones, key=lambda z: (abs(z["key"] - key), abs(z["vel"] - vel)))
        wav = self._load_ogg(best["file"])
        semitone_diff = key - best["key"] if info.get("kind") != "kit" else 0
        vel_scale = (vel / max(best["vel"], 1)) ** 0.7
        vel_scale = float(np.clip(vel_scale, 0.25, 1.35))
        return wav, semitone_diff, vel_scale

    def render_note(
        self,
        inst_id: str,
        pitch: int,
        vel: int,
        dur_sec: float | None,
    ) -> np.ndarray:
        wav, semi, vscale = self._pick_zone(inst_id, pitch, vel)
        if semi != 0:
            ratio = 2.0 ** (semi / 12.0)
            n_out = max(1, int(len(wav) / ratio))
            idx = np.arange(n_out, dtype=np.float32) * ratio
            idx = np.clip(idx, 0.0, float(len(wav) - 1))
            i0 = idx.astype(np.int32)
            i1 = np.minimum(i0 + 1, len(wav) - 1)
            frac = idx - i0
            wav = wav[i0] * (1.0 - frac) + wav[i1] * frac
        else:
            wav = wav.copy()

        wav *= vscale
        rel_sec = float(self.manifest[inst_id].get("release", 0.08))
        if dur_sec is not None:
            hold_n = int(dur_sec * SAMPLE_RATE)
            rel_n = max(16, int(rel_sec * SAMPLE_RATE))
            total_n = min(len(wav), hold_n + rel_n)
            wav = wav[:total_n]
            if total_n > hold_n:
                fade_len = total_n - hold_n
                wav[hold_n:] *= np.linspace(1.0, 0.0, fade_len, dtype=np.float32)
            elif total_n > 32:
                wav[-32:] *= np.linspace(1.0, 0.0, 32, dtype=np.float32)
        return wav

    def render_bars(
        self,
        bars: list[dict],
        bass_override: list[list[tuple[int, int, int, int]]] | None,
        bpm: float,
    ) -> np.ndarray:
        sec_per_tick = 60.0 / (bpm * TICKS_PER_BEAT)
        total_sec = len(bars) * TICKS_PER_BAR * sec_per_tick + 2.0
        mix = np.zeros((int(total_sec * SAMPLE_RATE), 2), dtype=np.float32)

        def add_stereo(sig: np.ndarray, start_sample: int, gain: float, pan: float) -> None:
            if start_sample >= len(mix):
                return
            end = min(len(mix), start_sample + len(sig))
            seg = sig[: end - start_sample] * gain
            # Equal-power pan (-1..1)
            ang = (pan + 1.0) * (np.pi / 4.0)
            mix[start_sample:end, 0] += seg * np.cos(ang)
            mix[start_sample:end, 1] += seg * np.sin(ang)

        for b_idx, bar in enumerate(bars):
            bar_start_tick = b_idx * TICKS_PER_BAR

            # Drums (centered, crisp)
            for pos, d_role, vb in bar["drums"]:
                t_sec = (bar_start_tick + pos) * sec_per_tick
                gm_note = drum_role_to_gm(d_role)
                vel = VEL_DECODE[vb]
                sig = self.render_note("kit", gm_note, vel, dur_sec=None)
                add_stereo(sig, int(t_sec * SAMPLE_RATE), gain=0.58, pan=0.0)

            # Guitar (left-panned)
            for pos, pitch, vb, db in bar["guitar"]:
                t_sec = (bar_start_tick + pos) * sec_per_tick
                dur_sec = max(0.08, DUR_BINS[db] * sec_per_tick)
                sig = self.render_note("clean", pitch, VEL_DECODE[vb], dur_sec=dur_sec)
                add_stereo(sig, int(t_sec * SAMPLE_RATE), gain=0.28, pan=-0.38)

            # Keys (right-panned)
            for pos, pitch, vb, db in bar["keys"]:
                t_sec = (bar_start_tick + pos) * sec_per_tick
                dur_sec = max(0.10, DUR_BINS[db] * sec_per_tick)
                sig = self.render_note("epiano", pitch, VEL_DECODE[vb], dur_sec=dur_sec)
                add_stereo(sig, int(t_sec * SAMPLE_RATE), gain=0.26, pan=0.38)

            # Other (subtle, slightly wide)
            for pos, pitch, vb, db in bar["other"][:12]:
                t_sec = (bar_start_tick + pos) * sec_per_tick
                dur_sec = max(0.10, DUR_BINS[db] * sec_per_tick)
                sig = self.render_note("piano", pitch, VEL_DECODE[vb], dur_sec=dur_sec)
                add_stereo(sig, int(t_sec * SAMPLE_RATE), gain=0.16, pan=0.15)

            # Bass (prominent, dead center so the listener hears every groove choice clearly!)
            bass_events = bass_override[b_idx] if bass_override is not None else bar["bass"]
            for pos, pitch, vb, db in bass_events:
                t_sec = (bar_start_tick + pos) * sec_per_tick
                dur_sec = max(0.07, DUR_BINS[db] * sec_per_tick)
                sig = self.render_note("electric", pitch, VEL_DECODE[vb], dur_sec=dur_sec)
                add_stereo(sig, int(t_sec * SAMPLE_RATE), gain=0.88, pan=0.0)

        # Gentle peak normalization + soft-clip safety at -1.5 dBFS
        peak = float(np.max(np.abs(mix)))
        if peak > 1e-6:
            mix = mix * (0.84 / peak)
        mix = np.tanh(mix * 1.05) / np.tanh(1.05)
        return mix


def pick_diverse_demo_songs(songs: list[dict], rollout_bars: int = 16) -> list[tuple[dict, int, str]]:
    """Pick 3 diverse unseen test songs (slow/groovy, mid-tempo rock/pop, upbeat/busy)."""
    cands = []
    for s in songs:
        bars = s["bars"]
        if len(bars) < rollout_bars + 8:
            continue
        best_start = None
        best_score = -1.0
        for start in range(4, len(bars) - rollout_bars, 4):
            seg = bars[start : start + rollout_bars]
            n_bass = sum(1 for b in seg if len(b["bass"]) >= 3)
            n_drums = sum(1 for b in seg if any(d[1] == 0 for d in b["drums"]) and any(d[1] == 1 for d in b["drums"]))
            n_harm = sum(1 for b in seg if b["guitar"] or b["keys"])
            n_chords = len({b["chord"] for b in seg if b["chord"] < CHORD_N})
            if n_bass >= 14 and n_drums >= 14 and n_harm >= 14 and n_chords >= 3:
                avg_notes = float(np.mean([len(b["bass"]) for b in seg]))
                score = n_bass + n_drums + n_harm + 2.0 * min(n_chords, 6) + min(avg_notes, 8.0)
                if score > best_score:
                    best_score = score
                    best_start = start
        if best_start is not None:
            cands.append((s, best_start, s["bpm"]))

    cands.sort(key=lambda x: x[2])
    if len(cands) < 3:
        return [(s, st, f"bpm{int(round(bpm))}") for s, st, bpm in cands]

    picks = [
        (cands[len(cands) // 6][0], cands[len(cands) // 6][1], "slow_groove"),
        (cands[len(cands) // 2][0], cands[len(cands) // 2][1], "mid_tempo"),
        (cands[(5 * len(cands)) // 6][0], cands[(5 * len(cands)) // 6][1], "upbeat_drive"),
    ]
    return picks


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", type=Path, default=Path("research/data/slakh_processed"))
    parser.add_argument("--runs-dir", type=Path, default=Path("research/runs"))
    parser.add_argument("--demos-dir", type=Path, default=Path("research/demos"))
    parser.add_argument("--archs", nargs="+", default=["gpt_decoder", "encdec_crossattn", "compact_fast"])
    parser.add_argument("--bars", type=int, default=16)
    args = parser.parse_args()

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    tok = RemiPlusTokenizer()
    sampler = JamstateSampler()

    with open(args.data_dir / "test.pkl", "rb") as f:
        test_songs = pickle.load(f)

    # Load all trained models
    models = {}
    for arch in args.archs:
        ckpt = torch.load(args.runs_dir / arch / "best.pt", map_location=device, weights_only=False)
        m = build_model(arch, tok.vocab_size).to(device)
        m.load_state_dict(ckpt["state_dict"])
        m.eval()
        models[arch] = m

    picks = pick_diverse_demo_songs(test_songs, rollout_bars=args.bars)
    args.demos_dir.mkdir(parents=True, exist_ok=True)
    manifest_out = []

    for idx, (song, start, label) in enumerate(picks, 1):
        sid = song["song_id"]
        bpm = song["bpm"]
        seg_bars = song["bars"][start : start + args.bars]
        song_entry = {
            "demo_index": idx,
            "song_id": sid,
            "label": label,
            "bpm": round(bpm, 1),
            "start_bar": start,
            "n_bars": args.bars,
            "files": {},
            "metrics": {},
        }

        # 1. Real bassist
        real_wav = sampler.render_bars(seg_bars, bass_override=None, bpm=bpm)
        real_path = args.demos_dir / f"demo{idx}_{label}_{sid}_0_real_bass.wav"
        sf.write(real_path, real_wav, SAMPLE_RATE, subtype="PCM_16")
        song_entry["files"]["real_bass"] = str(real_path.resolve())
        song_entry["metrics"]["real_bass"] = score_bass_bars(seg_bars, [b["bass"] for b in seg_bars])

        # 2. Each AI architecture (16-bar autoregressive rollout!)
        for m_idx, arch in enumerate(args.archs, 1):
            torch.manual_seed(100 + idx)
            gen_bass = rollout_excerpt(models[arch], tok, song, start, n_bars=args.bars, temperature=0.80, top_p=0.90)
            wav = sampler.render_bars(seg_bars, bass_override=gen_bass, bpm=bpm)
            wav_path = args.demos_dir / f"demo{idx}_{label}_{sid}_{m_idx}_{arch}.wav"
            sf.write(wav_path, wav, SAMPLE_RATE, subtype="PCM_16")
            song_entry["files"][arch] = str(wav_path.resolve())
            song_entry["metrics"][arch] = score_bass_bars(seg_bars, gen_bass)

        manifest_out.append(song_entry)
        print(f"Rendered demo {idx} ({label}, {sid}, {bpm:.0f} BPM) -> {args.demos_dir}")

    with open(args.demos_dir / "demos_manifest.json", "w") as f:
        json.dump(manifest_out, f, indent=2)
    print(f"All demos written to {args.demos_dir}")


if __name__ == "__main__":
    main()
