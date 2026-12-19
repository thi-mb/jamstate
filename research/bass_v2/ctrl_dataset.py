"""Controllable Slakh2100 bass dataset with ENERGY/MOVEMENT tokens & silence-drop augmentation."""

from __future__ import annotations

import copy
import pickle
import random
from pathlib import Path

import torch
from torch.utils.data import Dataset

from ctrl_tokenizer import (
    CHORD_N,
    CHORD_NONE,
    ControllableRemiTokenizer,
    ENERGY_AUTO,
    MOVEMENT_AUTO,
    compute_bar_energy,
    compute_bar_movement,
)


class ControllableBassDataset(Dataset):
    def __init__(
        self,
        pkl_path: str | Path,
        tokenizer: ControllableRemiTokenizer,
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

        self.samples: list[tuple[int, int, bool, int, int]] = []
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
                self.samples.append((s_idx, t, is_chord_change, energy, movement))

    def __len__(self) -> int:
        return len(self.samples)

    def __getitem__(self, idx: int) -> dict:
        s_idx, t, is_chord_change, energy, movement = self.samples[idx]
        bars = self.songs[s_idx]["bars"]
        ctx_bars = bars[t - self.ctx_bars : t]
        tgt_bar = bars[t]

        if self.mode == "train":
            transpose = random.randint(-6, 5)

            # 6% synthetic silence-drop augmentation: band mutes for 1-2 bars -> bass rests!
            if random.random() < 0.06 and len(tgt_bar["bass"]) > 0:
                ctx_mod = copy.deepcopy(ctx_bars)
                n_mute = 2 if random.random() < 0.7 else 1
                for k in range(-n_mute, 0):
                    ctx_mod[k]["drums"] = []
                    ctx_mod[k]["guitar"] = []
                    ctx_mod[k]["keys"] = []
                    ctx_mod[k]["other"] = []
                    ctx_mod[k]["chord"] = CHORD_N
                # Half the time drop ENERGY to AUTO so model learns organic silence-drop too!
                e_tok = ENERGY_AUTO if random.random() < 0.5 else 0
                m_tok = MOVEMENT_AUTO if random.random() < 0.5 else 0
                src_ids, dec_prefix = self.tok.build_context(
                    ctx_mod,
                    target_chord=CHORD_N,
                    energy=e_tok,
                    movement=m_tok,
                    transpose=transpose,
                    style=self.style,
                    drop_bass_mode="none",
                    max_ctx_len=self.max_ctx_len,
                )
                tgt_ids = [self.tok.eos_id]
                return {
                    "src_ids": src_ids,
                    "dec_prefix": dec_prefix,
                    "tgt_ids": tgt_ids,
                    "is_chord_change": False,
                }

            # Self-history dropout
            r_bass = random.random()
            if r_bass < 0.22:
                drop_bass_mode = "all"
            elif r_bass < 0.32:
                drop_bass_mode = "last"
            elif r_bass < 0.42:
                drop_bass_mode = "half"
            else:
                drop_bass_mode = "none"

            # Smart chord dropout
            tgt_chord = tgt_bar["chord"]
            if tgt_chord < CHORD_N:
                drop_prob = 0.10 if is_chord_change else 0.35
                if random.random() < drop_prob:
                    tgt_chord = CHORD_NONE

            # Control dropout (30% each independently -> supports organic mode AND CFG!)
            e_tok = ENERGY_AUTO if random.random() < 0.30 else energy
            m_tok = MOVEMENT_AUTO if random.random() < 0.30 else movement

        elif self.mode == "val_auto":
            transpose = 0
            drop_bass_mode = "none"
            tgt_chord = tgt_bar["chord"]
            e_tok = ENERGY_AUTO
            m_tok = MOVEMENT_AUTO
        elif self.mode == "val_controlled":
            transpose = 0
            drop_bass_mode = "none"
            tgt_chord = tgt_bar["chord"]
            e_tok = energy
            m_tok = movement
        elif self.mode == "test_ear":
            transpose = 0
            drop_bass_mode = "none"
            tgt_chord = CHORD_NONE
            e_tok = ENERGY_AUTO
            m_tok = MOVEMENT_AUTO
        else:
            transpose = 0
            drop_bass_mode = "none"
            tgt_chord = tgt_bar["chord"]
            e_tok = energy
            m_tok = movement

        src_ids, dec_prefix = self.tok.build_context(
            ctx_bars,
            target_chord=tgt_chord,
            energy=e_tok,
            movement=m_tok,
            transpose=transpose,
            style=self.style,
            drop_bass_mode=drop_bass_mode,
            max_ctx_len=self.max_ctx_len,
        )
        tgt_ids = self.tok.encode_target_bass(
            tgt_bar["bass"][: (self.max_tgt_len - 1) // 4],
            transpose=transpose,
        )
        return {
            "src_ids": src_ids,
            "dec_prefix": dec_prefix,
            "tgt_ids": tgt_ids,
            "is_chord_change": is_chord_change,
        }


def make_encdec_collate(pad_id: int):
    def collate(batch: list[dict]) -> dict[str, torch.Tensor]:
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
            "is_chord_change": torch.tensor([x["is_chord_change"] for x in batch], dtype=torch.bool),
        }

    return collate
