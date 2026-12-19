"""Phase 2 multi-genre controllable bass dataset.

Extends v2 by:
1. Reading per-song `style` ('ROCK', 'JAZZ', 'FUNK', 'METAL', 'BLUES', 'POP').
2. Putting <STYLE:...> into BOTH the Encoder header AND the 6-token Decoder prefix:
   [STYLE, TARGET_BAR, CHORD_N, ENERGY_N, MOVEMENT_N, ROLE:BASS]
   (100% compatible with Phase 1 encdec_v2_ctrl weights & 198-token vocabulary!)
3. 25% style dropout -> <STYLE:GENERAL> for organic jamming and Style Classifier-Free Guidance.
4. Providing balanced per-genre sampling weights so smaller genres (BLUES, JAZZ) get equal love.
"""

from __future__ import annotations

import copy
import pickle
import random
import sys
from collections import Counter
from pathlib import Path

import torch
from torch.utils.data import Dataset

sys.path.append(str(Path(__file__).resolve().parent.parent / "bass_v2"))
sys.path.append(str(Path(__file__).resolve().parent.parent / "bass_mvp"))

from ctrl_tokenizer import (  # noqa: E402
    CHORD_N,
    CHORD_NONE,
    ControllableRemiTokenizer,
    ENERGY_AUTO,
    MOVEMENT_AUTO,
    compute_bar_energy,
    compute_bar_movement,
    transpose_chord,
)


def build_genre_context(
    tok: ControllableRemiTokenizer,
    bars: list[dict],
    target_chord: int,
    style: str = "GENERAL",
    energy: int = ENERGY_AUTO,
    movement: int = MOVEMENT_AUTO,
    transpose: int = 0,
    drop_bass_mode: str = "none",
    max_ctx_len: int = 384,
) -> tuple[list[int], list[int]]:
    """Build encoder src_ids and 6-token style-aware decoder prefix."""
    src_ids, base_prefix = tok.build_context(
        bars=bars,
        target_chord=target_chord,
        energy=energy,
        movement=movement,
        transpose=transpose,
        style=style,
        drop_bass_mode=drop_bass_mode,
        max_ctx_len=max_ctx_len,
    )
    # Prepend <STYLE:...> directly into the decoder prefix too so every generated note attends to it!
    dec_prefix = [tok.style_ids[style]] + base_prefix
    return src_ids, dec_prefix


class GenreBassDataset(Dataset):
    def __init__(
        self,
        pkl_path: str | Path,
        tokenizer: ControllableRemiTokenizer,
        ctx_bars: int = 4,
        max_ctx_len: int = 384,
        max_tgt_len: int = 128,
        mode: str = "train",
    ) -> None:
        self.tok = tokenizer
        self.ctx_bars = ctx_bars
        self.max_ctx_len = max_ctx_len
        self.max_tgt_len = max_tgt_len
        self.mode = mode

        with open(pkl_path, "rb") as f:
            self.songs: list[dict] = pickle.load(f)

        self.samples: list[tuple[int, int, bool, int, int, str]] = []
        self.genre_window_counts: Counter = Counter()

        for s_idx, song in enumerate(self.songs):
            bars = song["bars"]
            style = song.get("style", "GENERAL")
            for t in range(ctx_bars, len(bars)):
                prev_bars = bars[t - ctx_bars : t]
                band_active = any(
                    b["drums"] or b["guitar"] or b["keys"] or b["other"]
                    for b in prev_bars
                )
                if not band_active:
                    continue
                target_has_bass = len(bars[t]["bass"]) > 0
                recent_has_bass = any(len(b["bass"]) > 0 for b in prev_bars[-2:])
                if not (target_has_bass or recent_has_bass):
                    continue

                prev_chord = bars[t - 1]["chord"]
                curr_chord = bars[t]["chord"]
                is_chord_change = (
                    curr_chord < CHORD_N
                    and prev_chord < CHORD_N
                    and curr_chord != prev_chord
                )
                energy = compute_bar_energy(bars[t]["bass"])
                movement = compute_bar_movement(bars[t]["bass"])
                self.samples.append((s_idx, t, is_chord_change, energy, movement, style))
                self.genre_window_counts[style] += 1

    def sample_weights(self, power: float = 0.75) -> torch.DoubleTensor:
        """Inverse-frequency^power weights so every genre gets balanced gradient updates."""
        w = [1.0 / (self.genre_window_counts[s[5]] ** power) for s in self.samples]
        return torch.tensor(w, dtype=torch.double)

    def __len__(self) -> int:
        return len(self.samples)

    def __getitem__(self, idx: int) -> dict:
        s_idx, t, is_chord_change, energy, movement, true_style = self.samples[idx]
        bars = self.songs[s_idx]["bars"]
        ctx_bars = bars[t - self.ctx_bars : t]
        tgt_bar = bars[t]

        if self.mode == "train":
            transpose = random.randint(-6, 5)
            style = "GENERAL" if random.random() < 0.25 else true_style

            # 6% synthetic silence-drop augmentation
            if random.random() < 0.06 and len(tgt_bar["bass"]) > 0:
                ctx_mod = copy.deepcopy(ctx_bars)
                n_mute = 2 if random.random() < 0.7 else 1
                for k in range(-n_mute, 0):
                    ctx_mod[k]["drums"] = []
                    ctx_mod[k]["guitar"] = []
                    ctx_mod[k]["keys"] = []
                    ctx_mod[k]["other"] = []
                    ctx_mod[k]["chord"] = CHORD_N
                e_tok = ENERGY_AUTO if random.random() < 0.5 else 0
                m_tok = MOVEMENT_AUTO if random.random() < 0.5 else 0
                src_ids, dec_prefix = build_genre_context(
                    self.tok, ctx_mod, CHORD_N, style=style, energy=e_tok, movement=m_tok,
                    transpose=transpose, drop_bass_mode="none", max_ctx_len=self.max_ctx_len,
                )
                return {
                    "src_ids": src_ids,
                    "dec_prefix": dec_prefix,
                    "tgt_ids": [self.tok.eos_id],
                    "style": true_style,
                    "is_chord_change": False,
                }

            # Self-history dropout (slightly stronger 28% all-drop so style + band carry more weight!)
            r_bass = random.random()
            if r_bass < 0.28:
                drop_bass_mode = "all"
            elif r_bass < 0.38:
                drop_bass_mode = "last"
            elif r_bass < 0.48:
                drop_bass_mode = "half"
            else:
                drop_bass_mode = "none"

            tgt_chord = tgt_bar["chord"]
            if tgt_chord < CHORD_N:
                drop_prob = 0.10 if is_chord_change else 0.35
                if random.random() < drop_prob:
                    tgt_chord = CHORD_NONE

            e_tok = ENERGY_AUTO if random.random() < 0.35 else energy
            m_tok = MOVEMENT_AUTO if random.random() < 0.35 else movement

        elif self.mode == "val_styled_auto":
            # Style given, ENERGY/MOVEMENT set to AUTO -> measures pure style steering!
            transpose = 0
            style = true_style
            drop_bass_mode = "none"
            tgt_chord = tgt_bar["chord"]
            e_tok = ENERGY_AUTO
            m_tok = MOVEMENT_AUTO
        elif self.mode == "val_general_auto":
            # Style hidden (GENERAL), ENERGY/MOVEMENT AUTO -> baseline for style gain!
            transpose = 0
            style = "GENERAL"
            drop_bass_mode = "none"
            tgt_chord = tgt_bar["chord"]
            e_tok = ENERGY_AUTO
            m_tok = MOVEMENT_AUTO
        elif self.mode == "val_styled_ctrl":
            # Style + ENERGY + MOVEMENT all given -> full jamstate bandleader mode!
            transpose = 0
            style = true_style
            drop_bass_mode = "none"
            tgt_chord = tgt_bar["chord"]
            e_tok = energy
            m_tok = movement
        elif self.mode == "val_styled_nobass":
            # Style given, NO bass self-history -> cold-start pure genre+band test!
            transpose = 0
            style = true_style
            drop_bass_mode = "all"
            tgt_chord = tgt_bar["chord"]
            e_tok = ENERGY_AUTO
            m_tok = MOVEMENT_AUTO
        elif self.mode == "val_general_nobass":
            transpose = 0
            style = "GENERAL"
            drop_bass_mode = "all"
            tgt_chord = tgt_bar["chord"]
            e_tok = ENERGY_AUTO
            m_tok = MOVEMENT_AUTO
        else:
            raise ValueError(f"Unknown mode: {self.mode}")

        src_ids, dec_prefix = build_genre_context(
            self.tok, ctx_bars, tgt_chord, style=style, energy=e_tok, movement=m_tok,
            transpose=transpose, drop_bass_mode=drop_bass_mode, max_ctx_len=self.max_ctx_len,
        )
        tgt_ids = self.tok.encode_target_bass(
            tgt_bar["bass"][: (self.max_tgt_len - 1) // 4],
            transpose=transpose,
        )
        return {
            "src_ids": src_ids,
            "dec_prefix": dec_prefix,
            "tgt_ids": tgt_ids,
            "style": true_style,
            "is_chord_change": is_chord_change,
        }


def make_genre_collate(pad_id: int):
    def collate(batch: list[dict]) -> dict:
        src_seqs = [x["src_ids"] for x in batch]
        dec_in_seqs = [x["dec_prefix"] + x["tgt_ids"][:-1] for x in batch]
        dec_lbl_seqs = [[-100] * (len(x["dec_prefix"]) - 1) + x["tgt_ids"] for x in batch]

        max_src = ((max(len(x) for x in src_seqs) + 7) // 8) * 8
        max_tgt = ((max(len(x) for x in dec_in_seqs) + 7) // 8) * 8
        B = len(batch)

        src_ids = torch.full((B, max_src), pad_id, dtype=torch.long)
        src_pad_mask = torch.ones((B, max_src), dtype=torch.bool)
        dec_ids = torch.full((B, max_tgt), pad_id, dtype=torch.long)
        labels = torch.full((B, max_tgt), -100, dtype=torch.long)

        for i, (s, d_in, d_lbl) in enumerate(zip(src_seqs, dec_in_seqs, dec_lbl_seqs)):
            src_ids[i, : len(s)] = torch.tensor(s, dtype=torch.long)
            src_pad_mask[i, : len(s)] = False
            dec_ids[i, : len(d_in)] = torch.tensor(d_in, dtype=torch.long)
            labels[i, : len(d_lbl)] = torch.tensor(d_lbl, dtype=torch.long)

        return {
            "src_ids": src_ids,
            "src_pad_mask": src_pad_mask,
            "dec_ids": dec_ids,
            "labels": labels,
            "styles": [x["style"] for x in batch],
            "is_chord_change": torch.tensor([x["is_chord_change"] for x in batch], dtype=torch.bool),
        }

    return collate
