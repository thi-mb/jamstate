"""PyTorch Dataset and Collate functions for causal 4-bar -> 1-bar bass modeling.

Supports both Decoder-Only and Encoder-Decoder batch formats with identical target tokens
so validation loss and perplexity are strictly apples-to-apples comparable across architectures.
"""

from __future__ import annotations

import pickle
import random
from pathlib import Path

import torch
from torch.utils.data import Dataset

from tokenizer import CHORD_N, CHORD_NONE, RemiPlusTokenizer


class SlakhBassDataset(Dataset):
    """4-bar causal context -> 1-bar target bass dataset."""

    def __init__(
        self,
        pkl_path: str | Path,
        tokenizer: RemiPlusTokenizer,
        ctx_bars: int = 4,
        max_ctx_len: int = 384,
        max_tgt_len: int = 128,
        mode: str = "train",
        style: str = "GENERAL",
    ) -> None:
        self.tok = tokenizer
        self.ctx_bars = ctx_bars
        self.max_ctx_len = max_ctx_len
        self.max_tgt_len = max_tgt_len
        self.mode = mode
        self.style = style

        with open(pkl_path, "rb") as f:
            self.songs: list[dict] = pickle.load(f)

        # Build index of valid (song_idx, target_bar_idx) windows.
        # Keep windows where the band has activity in the context AND either bass plays
        # or bass played recently (so the model also learns when to rest / drop out!).
        self.samples: list[tuple[int, int, bool]] = []
        for s_idx, song in enumerate(self.songs):
            bars = song["bars"]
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
                # Include all active bass bars + silence transitions after active bass
                if not (target_has_bass or recent_has_bass):
                    continue

                prev_chord = bars[t - 1]["chord"]
                curr_chord = bars[t]["chord"]
                is_chord_change = (
                    curr_chord < CHORD_N
                    and prev_chord < CHORD_N
                    and curr_chord != prev_chord
                )
                self.samples.append((s_idx, t, is_chord_change))

    def __len__(self) -> int:
        return len(self.samples)

    def __getitem__(self, idx: int) -> dict:
        s_idx, t, is_chord_change = self.samples[idx]
        bars = self.songs[s_idx]["bars"]
        ctx_bars = bars[t - self.ctx_bars : t]
        tgt_bar = bars[t]

        if self.mode == "train":
            transpose = random.randint(-6, 5)
            # Self-history dropout to prevent "ignore the band" shortcut
            r_bass = random.random()
            if r_bass < 0.20:
                drop_bass_mode = "all"
            elif r_bass < 0.30:
                drop_bass_mode = "last"
            elif r_bass < 0.40:
                drop_bass_mode = "half"
            else:
                drop_bass_mode = "none"

            # Smart chord dropout: preserve chord changes (chart mode), drop more often on continuing grooves
            tgt_chord = tgt_bar["chord"]
            if tgt_chord < CHORD_N:
                drop_prob = 0.10 if is_chord_change else 0.35
                if random.random() < drop_prob:
                    tgt_chord = CHORD_NONE
        elif self.mode == "test_ear":
            transpose = 0
            drop_bass_mode = "none"
            tgt_chord = CHORD_NONE
        elif self.mode == "test_nobass_hist":
            transpose = 0
            drop_bass_mode = "all"
            tgt_chord = tgt_bar["chord"]
        else:  # val / test_chart
            transpose = 0
            drop_bass_mode = "none"
            tgt_chord = tgt_bar["chord"]

        ctx_ids = self.tok.build_context(
            ctx_bars,
            target_chord=tgt_chord,
            transpose=transpose,
            style=self.style,
            drop_bass_mode=drop_bass_mode,
            max_ctx_len=self.max_ctx_len,
        )
        # Cap target notes at 30 (30*4 + 1 = 121 <= max_tgt_len)
        tgt_ids = self.tok.encode_target_bass(
            tgt_bar["bass"][: (self.max_tgt_len - 1) // 4],
            transpose=transpose,
        )

        return {
            "ctx_ids": ctx_ids,
            "tgt_ids": tgt_ids,
            "is_chord_change": is_chord_change,
        }


def make_collate_fn(pad_id: int, role_bass_id: int, arch_type: str):
    """Build collate function for either 'decoder' or 'encdec' architecture."""

    def collate_decoder(batch: list[dict]) -> dict[str, torch.Tensor]:
        input_seqs = []
        label_seqs = []
        for item in batch:
            ctx = item["ctx_ids"]
            tgt = item["tgt_ids"]
            full = ctx + tgt
            inp = full[:-1]
            # Predict tgt[0] from ctx[-1] (<ROLE:BASS>), up to tgt[-1] (<EOS>) from tgt[-2]
            lbl = [-100] * (len(ctx) - 1) + tgt
            input_seqs.append(inp)
            label_seqs.append(lbl)

        max_len = max(len(x) for x in input_seqs)
        # Round up to multiple of 8 for Tensor Core efficiency
        max_len = ((max_len + 7) // 8) * 8
        B = len(batch)
        input_ids = torch.full((B, max_len), pad_id, dtype=torch.long)
        labels = torch.full((B, max_len), -100, dtype=torch.long)
        for i, (inp, lbl) in enumerate(zip(input_seqs, label_seqs)):
            input_ids[i, : len(inp)] = torch.tensor(inp, dtype=torch.long)
            labels[i, : len(lbl)] = torch.tensor(lbl, dtype=torch.long)
        return {
            "input_ids": input_ids,
            "labels": labels,
            "is_chord_change": torch.tensor([x["is_chord_change"] for x in batch], dtype=torch.bool),
        }

    def collate_encdec(batch: list[dict]) -> dict[str, torch.Tensor]:
        src_seqs = [item["ctx_ids"] for item in batch]
        dec_in_seqs = [[role_bass_id] + item["tgt_ids"][:-1] for item in batch]
        dec_lbl_seqs = [item["tgt_ids"] for item in batch]

        max_src = ((max(len(x) for x in src_seqs) + 7) // 8) * 8
        max_tgt = ((max(len(x) for x in dec_in_seqs) + 7) // 8) * 8
        B = len(batch)

        src_ids = torch.full((B, max_src), pad_id, dtype=torch.long)
        src_pad_mask = torch.ones((B, max_src), dtype=torch.bool)  # True = masked/pad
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
            "is_chord_change": torch.tensor([x["is_chord_change"] for x in batch], dtype=torch.bool),
        }

    return collate_encdec if arch_type == "encdec" else collate_decoder
