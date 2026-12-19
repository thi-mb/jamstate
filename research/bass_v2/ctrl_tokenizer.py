"""v2 Controllable REMI+ tokenizer with self-supervised ENERGY and MOVEMENT controls.

Maps 1-to-1 onto jamstate's bandleader controls:
- ENERGY:0..3  <-> jamstate's 4 intensity LEVELS (sparse / laid-back / steady / driving) + AUTO
- MOVEMENT:0..2 <-> anchor-pedal / root-fifth-octave / walking-fills + AUTO
- STYLE:...    <-> reserved for Phase 2 multi-genre steering
"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Sequence

import numpy as np

# Reuse base music-theory helpers from v1
sys.path.append(str(Path(__file__).resolve().parent.parent / "bass_mvp"))
from tokenizer import (  # noqa: E402
    BASS_PITCH_MAX,
    BASS_PITCH_MIN,
    CHORD_N,
    CHORD_NAMES,
    CHORD_NONE,
    DRUM_ROLES,
    DUR_BINS,
    PITCH_MAX,
    PITCH_MIN,
    ROLES,
    STYLES,
    TICKS_PER_BAR,
    TICKS_PER_BEAT,
    VEL_DECODE,
    VEL_NAMES,
    chord_pitch_classes,
    chord_root,
    drum_role_to_gm,
    fold_pitch,
    transpose_chord,
)

ENERGY_LEVELS = ["0", "1", "2", "3", "AUTO"]
ENERGY_AUTO = 4

MOVEMENT_LEVELS = ["0", "1", "2", "AUTO"]
MOVEMENT_AUTO = 3


def compute_bar_energy(bass_events: Sequence[tuple[int, int, int, int]]) -> int:
    """Compute self-supervised energy level 0..3 matching jamstate's 4 LEVELS."""
    n = len(bass_events)
    if n == 0:
        return 0
    mean_v = float(np.mean([VEL_DECODE[x[2]] for x in bass_events])) / 127.0
    score = n * (0.5 + 0.5 * mean_v)
    if score < 1.8:
        return 0
    if score < 3.6:
        return 1
    if score < 6.0:
        return 2
    return 3


def compute_bar_movement(bass_events: Sequence[tuple[int, int, int, int]]) -> int:
    """Compute self-supervised melodic movement 0..2 (0=anchor, 1=fifth/octave, 2=walking/fills)."""
    if not bass_events:
        return 0
    unique_pitches = len({x[1] for x in bass_events})
    if unique_pitches <= 1:
        return 0
    if unique_pitches == 2:
        return 1
    return 2


class ControllableRemiTokenizer:
    """REMI+ vocabulary extended with explicit <ENERGY> and <MOVEMENT> bar controls."""

    def __init__(self) -> None:
        tokens: list[str] = ["<PAD>", "<BOS>", "<EOS>", "<SEP>"]
        for s in STYLES:
            tokens.append(f"<STYLE:{s}>")
        for c in CHORD_NAMES:
            tokens.append(f"<CHORD:{c}>")
        for e in ENERGY_LEVELS:
            tokens.append(f"<ENERGY:{e}>")
        for m in MOVEMENT_LEVELS:
            tokens.append(f"<MOVEMENT:{m}>")
        for b in range(4):
            tokens.append(f"<BAR_{b}>")
        tokens.append("<TARGET_BAR>")
        for r in ROLES:
            tokens.append(f"<ROLE:{r}>")
        for p in range(TICKS_PER_BAR):
            tokens.append(f"<POS:{p}>")
        for d in DRUM_ROLES:
            tokens.append(f"<DRUM:{d}>")
        for p in range(PITCH_MIN, PITCH_MAX + 1):
            tokens.append(f"<PITCH:{p}>")
        for v in VEL_NAMES:
            tokens.append(f"<VEL:{v}>")
        for d in DUR_BINS:
            tokens.append(f"<DUR:{d}>")

        self.id_to_tok = tokens
        self.tok_to_id = {t: i for i, t in enumerate(tokens)}

        self.pad_id = self.tok_to_id["<PAD>"]
        self.bos_id = self.tok_to_id["<BOS>"]
        self.eos_id = self.tok_to_id["<EOS>"]
        self.sep_id = self.tok_to_id["<SEP>"]
        self.target_bar_id = self.tok_to_id["<TARGET_BAR>"]

        self.style_ids = {s: self.tok_to_id[f"<STYLE:{s}>"] for s in STYLES}
        self.chord_ids = [self.tok_to_id[f"<CHORD:{c}>"] for c in CHORD_NAMES]
        self.energy_ids = [self.tok_to_id[f"<ENERGY:{e}>"] for e in ENERGY_LEVELS]
        self.movement_ids = [self.tok_to_id[f"<MOVEMENT:{m}>"] for m in MOVEMENT_LEVELS]
        self.bar_ids = [self.tok_to_id[f"<BAR_{b}>"] for b in range(4)]
        self.role_ids = {r: self.tok_to_id[f"<ROLE:{r}>"] for r in ROLES}
        self.pos_ids = [self.tok_to_id[f"<POS:{p}>"] for p in range(TICKS_PER_BAR)]
        self.drum_ids = [self.tok_to_id[f"<DRUM:{d}>"] for d in DRUM_ROLES]
        self.pitch_ids = {p: self.tok_to_id[f"<PITCH:{p}>"] for p in range(PITCH_MIN, PITCH_MAX + 1)}
        self.vel_ids = [self.tok_to_id[f"<VEL:{v}>"] for v in VEL_NAMES]
        self.dur_ids = [self.tok_to_id[f"<DUR:{d}>"] for d in DUR_BINS]

        self.bass_pitch_token_ids = [self.pitch_ids[p] for p in range(BASS_PITCH_MIN, BASS_PITCH_MAX + 1)]
        self.pos_id_to_val = {tid: i for i, tid in enumerate(self.pos_ids)}
        self.pitch_id_to_val = {tid: p for p, tid in self.pitch_ids.items()}
        self.vel_id_to_val = {tid: i for i, tid in enumerate(self.vel_ids)}
        self.dur_id_to_val = {tid: i for i, tid in enumerate(self.dur_ids)}

    @property
    def vocab_size(self) -> int:
        return len(self.id_to_tok)

    def encode_drum_events(self, events: Sequence[tuple[int, int, int]]) -> list[int]:
        if not events:
            return []
        out = [self.role_ids["DRUMS"]]
        last_pos = -1
        for pos, role_idx, vel_bin in events:
            if pos != last_pos:
                out.append(self.pos_ids[pos])
                last_pos = pos
            out.append(self.drum_ids[role_idx])
            out.append(self.vel_ids[vel_bin])
        return out

    def encode_pitched_events(
        self,
        role: str,
        events: Sequence[tuple[int, int, int, int]],
        transpose: int = 0,
        include_dur: bool = True,
        include_vel: bool = True,
    ) -> list[int]:
        if not events:
            return []
        lo, hi = (BASS_PITCH_MIN, BASS_PITCH_MAX) if role == "BASS" else (PITCH_MIN, PITCH_MAX)
        out = [self.role_ids[role]]
        last_pos = -1
        for pos, pitch, vel_bin, dur_bin in events:
            p = fold_pitch(pitch + transpose, lo, hi)
            if pos != last_pos:
                out.append(self.pos_ids[pos])
                last_pos = pos
            out.append(self.pitch_ids[p])
            if include_vel:
                out.append(self.vel_ids[vel_bin])
            if include_dur:
                out.append(self.dur_ids[dur_bin])
        return out

    def encode_target_bass(
        self,
        events: Sequence[tuple[int, int, int, int]],
        transpose: int = 0,
    ) -> list[int]:
        out: list[int] = []
        for pos, pitch, vel_bin, dur_bin in events:
            p = fold_pitch(pitch + transpose, BASS_PITCH_MIN, BASS_PITCH_MAX)
            out.append(self.pos_ids[pos])
            out.append(self.pitch_ids[p])
            out.append(self.vel_ids[vel_bin])
            out.append(self.dur_ids[dur_bin])
        out.append(self.eos_id)
        return out

    def decode_target_bass(self, token_ids: Sequence[int]) -> list[tuple[int, int, int, int]]:
        events: list[tuple[int, int, int, int]] = []
        i = 0
        n = len(token_ids)
        while i < n:
            tid = int(token_ids[i])
            if tid == self.eos_id or tid == self.pad_id:
                break
            if tid in self.pos_id_to_val and i + 3 < n:
                pos = self.pos_id_to_val[tid]
                p_id = int(token_ids[i + 1])
                v_id = int(token_ids[i + 2])
                d_id = int(token_ids[i + 3])
                if (
                    p_id in self.pitch_id_to_val
                    and v_id in self.vel_id_to_val
                    and d_id in self.dur_id_to_val
                ):
                    events.append((
                        pos,
                        self.pitch_id_to_val[p_id],
                        self.vel_id_to_val[v_id],
                        self.dur_id_to_val[d_id],
                    ))
                    i += 4
                    continue
            i += 1
        events.sort(key=lambda e: e[0])
        dedup: list[tuple[int, int, int, int]] = []
        for ev in events:
            if dedup and dedup[-1][0] == ev[0]:
                dedup[-1] = ev
            else:
                dedup.append(ev)
        return dedup

    def build_target_prefix(
        self,
        target_chord: int,
        energy: int = ENERGY_AUTO,
        movement: int = MOVEMENT_AUTO,
        transpose: int = 0,
    ) -> list[int]:
        """5-token target header fed to BOTH the encoder tail and decoder prefix."""
        return [
            self.target_bar_id,
            self.chord_ids[transpose_chord(target_chord, transpose)],
            self.energy_ids[energy],
            self.movement_ids[movement],
            self.role_ids["BASS"],
        ]

    def build_context(
        self,
        bars: Sequence[dict],
        target_chord: int,
        energy: int = ENERGY_AUTO,
        movement: int = MOVEMENT_AUTO,
        transpose: int = 0,
        style: str = "GENERAL",
        drop_bass_mode: str = "none",
        max_ctx_len: int = 384,
    ) -> tuple[list[int], list[int]]:
        """Return (encoder_src_ids, decoder_prefix_ids)."""
        header = [self.bos_id, self.style_ids[style]]
        bar_chunks: list[list[int]] = []
        for idx, bar in enumerate(bars):
            chunk = [
                self.bar_ids[idx],
                self.chord_ids[transpose_chord(bar["chord"], transpose)],
            ]
            chunk.extend(self.encode_drum_events(bar["drums"][:20]))
            chunk.extend(self.encode_pitched_events(
                "GUITAR", bar["guitar"][:18], transpose=transpose, include_dur=False, include_vel=False
            ))
            chunk.extend(self.encode_pitched_events(
                "KEYS", bar["keys"][:18], transpose=transpose, include_dur=False, include_vel=False
            ))
            chunk.extend(self.encode_pitched_events(
                "OTHER", bar["other"][:12], transpose=transpose, include_dur=False, include_vel=False
            ))
            include_bass = True
            bass_events = bar["bass"][:24]
            if drop_bass_mode == "all":
                include_bass = False
            elif drop_bass_mode == "last" and idx == len(bars) - 1:
                include_bass = False
            elif drop_bass_mode == "half":
                bass_events = bass_events[::2]
            if include_bass and bass_events:
                chunk.extend(self.encode_pitched_events(
                    "BASS", bass_events, transpose=transpose, include_dur=True, include_vel=True
                ))
            bar_chunks.append(chunk)

        target_prefix = self.build_target_prefix(
            target_chord=target_chord,
            energy=energy,
            movement=movement,
            transpose=transpose,
        )

        budget = max_ctx_len - len(header) - len(target_prefix)
        kept: list[list[int]] = []
        used = 0
        for chunk in reversed(bar_chunks):
            if used + len(chunk) <= budget:
                kept.append(chunk)
                used += len(chunk)
            else:
                if not kept:
                    kept.append(chunk[:budget])
                break
        kept.reverse()

        src_ids = list(header)
        for chunk in kept:
            src_ids.extend(chunk)
        src_ids.extend(target_prefix)
        return src_ids, target_prefix
