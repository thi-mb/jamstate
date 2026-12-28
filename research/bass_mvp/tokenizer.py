"""REMI+ tokenizer for multi-track causal bass accompaniment modeling.

Vocabulary design:
- 48 ticks per 4/4 bar (12 ticks per quarter note -> exact 16th notes AND triplets).
- Separated band roles: DRUMS, BASS, GUITAR, KEYS, OTHER.
- Reserved STYLE/GENRE tokens for Phase 2 multi-genre training (Phase 1 uses GENERAL).
- 24 Major/Minor chord tokens + CHORD:N (no pitched band) + CHORD:NONE (dropped/ear-only).
- Monophonic bass target with pitch range MIDI 28..64 (E1..E4), 4 velocity buckets, 12 duration buckets.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Sequence

TICKS_PER_BEAT = 12
BEATS_PER_BAR = 4
TICKS_PER_BAR = TICKS_PER_BEAT * BEATS_PER_BAR  # 48

PITCH_MIN = 28  # E1
PITCH_MAX = 96  # C7
BASS_PITCH_MIN = 28  # E1
BASS_PITCH_MAX = 64  # E4

PITCH_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]

# 8 musical kit roles for compact drum representation
DRUM_ROLES = ["KICK", "SNARE", "CLAP", "HHC", "HHO", "TOM", "CYM", "PERC"]

# 4 velocity buckets (representative MIDI velocities for decoding)
VEL_BINS = [45, 75, 105, 127]
VEL_DECODE = [36, 64, 92, 118]
VEL_NAMES = ["PP", "MP", "MF", "FF"]

# 12 duration buckets in ticks (12 = quarter note, 48 = whole note)
DUR_BINS = [2, 3, 4, 6, 8, 9, 12, 16, 18, 24, 36, 48]

# Reserved style/genre tokens (Phase 1 uses GENERAL; Phase 2 unlocks genre steering)
STYLES = ["GENERAL", "ROCK", "JAZZ", "FUNK", "METAL", "BLUES", "JAM", "POP"]

ROLES = ["DRUMS", "BASS", "GUITAR", "KEYS", "OTHER"]

# Chord IDs:
#   0..11  -> C:maj .. B:maj
#   12..23 -> C:min .. B:min
#   24     -> N (no pitched harmony / drums only)
#   25     -> NONE (chord hidden / ear-only mode)
CHORD_N = 24
CHORD_NONE = 25
CHORD_NAMES = (
    [f"{n}:maj" for n in PITCH_NAMES]
    + [f"{n}:min" for n in PITCH_NAMES]
    + ["N", "NONE"]
)


def gm_drum_to_role(pitch: int) -> int:
    """Map General MIDI percussion pitch to 0..7 drum kit role."""
    if pitch in (35, 36):
        return 0  # KICK
    if pitch in (37, 38, 40):
        return 1  # SNARE
    if pitch == 39:
        return 2  # CLAP
    if pitch in (42, 44):
        return 3  # HHC
    if pitch == 46:
        return 4  # HHO
    if pitch in (41, 43, 45, 47, 48, 50):
        return 5  # TOM
    if pitch in (49, 51, 52, 53, 55, 57, 59):
        return 6  # CYM
    return 7  # PERC


def drum_role_to_gm(role_idx: int) -> int:
    return [36, 38, 39, 42, 46, 45, 51, 54][role_idx]


def quantize_vel(vel: int) -> int:
    for i, hi in enumerate(VEL_BINS):
        if vel <= hi:
            return i
    return len(VEL_BINS) - 1


def quantize_dur(ticks: int) -> int:
    best_i = 0
    best_d = abs(ticks - DUR_BINS[0])
    for i, d in enumerate(DUR_BINS[1:], 1):
        diff = abs(ticks - d)
        if diff < best_d:
            best_d = diff
            best_i = i
    return best_i


def transpose_chord(chord_id: int, semitones: int) -> int:
    if chord_id >= 24:
        return chord_id
    if chord_id < 12:
        return (chord_id + semitones) % 12
    return 12 + ((chord_id - 12 + semitones) % 12)


def chord_pitch_classes(chord_id: int) -> set[int]:
    """Return triad pitch classes (0..11) for a chord ID, or empty set for N/NONE."""
    if chord_id >= 24:
        return set()
    if chord_id < 12:
        r = chord_id
        return {r, (r + 4) % 12, (r + 7) % 12}
    r = chord_id - 12
    return {r, (r + 3) % 12, (r + 7) % 12}


def chord_root(chord_id: int) -> int | None:
    if chord_id >= 24:
        return None
    return chord_id % 12


def fold_pitch(pitch: int, lo: int, hi: int) -> int:
    """Fold a MIDI pitch by octaves into [lo, hi]."""
    while pitch < lo:
        pitch += 12
    while pitch > hi:
        pitch -= 12
    return max(lo, min(hi, pitch))


@dataclass(frozen=True)
class NoteEvent:
    pos: int       # 0..47 tick within bar
    pitch: int     # MIDI pitch (or drum role 0..7 for DRUMS)
    vel_bin: int   # 0..3
    dur_bin: int   # 0..11 (ignored for DRUMS)


class RemiPlusTokenizer:
    """Compact REMI+ vocabulary for 4-bar context -> 1-bar bass prediction."""

    def __init__(self) -> None:
        tokens: list[str] = ["<PAD>", "<BOS>", "<EOS>", "<SEP>"]
        for s in STYLES:
            tokens.append(f"<STYLE:{s}>")
        for c in CHORD_NAMES:
            tokens.append(f"<CHORD:{c}>")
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
        self.bar_ids = [self.tok_to_id[f"<BAR_{b}>"] for b in range(4)]
        self.role_ids = {r: self.tok_to_id[f"<ROLE:{r}>"] for r in ROLES}
        self.pos_ids = [self.tok_to_id[f"<POS:{p}>"] for p in range(TICKS_PER_BAR)]
        self.drum_ids = [self.tok_to_id[f"<DRUM:{d}>"] for d in DRUM_ROLES]
        self.pitch_ids = {p: self.tok_to_id[f"<PITCH:{p}>"] for p in range(PITCH_MIN, PITCH_MAX + 1)}
        self.vel_ids = [self.tok_to_id[f"<VEL:{v}>"] for v in VEL_NAMES]
        self.dur_ids = [self.tok_to_id[f"<DUR:{d}>"] for d in DUR_BINS]

        # Valid ID ranges for grammar-constrained bass decoding
        self.bass_pitch_token_ids = [self.pitch_ids[p] for p in range(BASS_PITCH_MIN, BASS_PITCH_MAX + 1)]
        self.pos_id_set = set(self.pos_ids)
        self.pos_id_to_val = {tid: i for i, tid in enumerate(self.pos_ids)}
        self.pitch_id_to_val = {tid: p for p, tid in self.pitch_ids.items()}
        self.vel_id_to_val = {tid: i for i, tid in enumerate(self.vel_ids)}
        self.dur_id_to_val = {tid: i for i, tid in enumerate(self.dur_ids)}

    @property
    def vocab_size(self) -> int:
        return len(self.id_to_tok)

    def encode_drum_events(self, events: Sequence[tuple[int, int, int]]) -> list[int]:
        """Encode drum events [(pos, drum_role, vel_bin)] sorted by (pos, role)."""
        out: list[int] = []
        if not events:
            return out
        out.append(self.role_ids["DRUMS"])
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
        """Encode pitched events [(pos, pitch, vel_bin, dur_bin)]."""
        out: list[int] = []
        if not events:
            return out
        lo, hi = (BASS_PITCH_MIN, BASS_PITCH_MAX) if role == "BASS" else (PITCH_MIN, PITCH_MAX)
        out.append(self.role_ids[role])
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
        """Encode monophonic target bass bar strictly as [POS, PITCH, VEL, DUR]* + <EOS>.

        Every bass note gets an explicit POS token so grammar-constrained decoding is trivial
        and strictly monotonic in time.
        """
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
        """Decode [POS, PITCH, VEL, DUR]* token stream back into bass events."""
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
        # Enforce monophonic non-overlapping ordering by pos
        events.sort(key=lambda e: e[0])
        dedup: list[tuple[int, int, int, int]] = []
        for ev in events:
            if dedup and dedup[-1][0] == ev[0]:
                dedup[-1] = ev
            else:
                dedup.append(ev)
        return dedup

    def build_context(
        self,
        bars: Sequence[dict],
        target_chord: int,
        transpose: int = 0,
        style: str = "GENERAL",
        drop_bass_mode: str = "none",
        max_ctx_len: int = 384,
    ) -> list[int]:
        """Build token sequence for 4 context bars + target bar header.

        bars: list of 4 bar dicts (oldest -> most recent).
        drop_bass_mode: 'none', 'all', 'last', or 'half'.
        """
        header = [
            self.bos_id,
            self.style_ids[style],
        ]
        bar_chunks: list[list[int]] = []
        for idx, bar in enumerate(bars):
            chunk = [
                self.bar_ids[idx],
                self.chord_ids[transpose_chord(bar["chord"], transpose)],
            ]
            # Drums (keep velocity so bassist feels accents & ghost notes)
            chunk.extend(self.encode_drum_events(bar["drums"][:20]))
            # Pitched band tracks (pitch + timing carries full harmony/rhythm cleanly in ~2x fewer tokens)
            chunk.extend(self.encode_pitched_events(
                "GUITAR", bar["guitar"][:18], transpose=transpose, include_dur=False, include_vel=False
            ))
            chunk.extend(self.encode_pitched_events(
                "KEYS", bar["keys"][:18], transpose=transpose, include_dur=False, include_vel=False
            ))
            chunk.extend(self.encode_pitched_events(
                "OTHER", bar["other"][:12], transpose=transpose, include_dur=False, include_vel=False
            ))
            # Bass self-history (with optional dropout during training!)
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

        target_header = [
            self.target_bar_id,
            self.chord_ids[transpose_chord(target_chord, transpose)],
            self.role_ids["BASS"],
        ]

        # Fit within max_ctx_len by preserving header + most recent bars + target_header
        budget = max_ctx_len - len(header) - len(target_header)
        kept: list[list[int]] = []
        used = 0
        for chunk in reversed(bar_chunks):
            if used + len(chunk) <= budget:
                kept.append(chunk)
                used += len(chunk)
            else:
                # Keep at least the truncated recent bar if nothing kept yet
                if not kept:
                    kept.append(chunk[:budget])
                break
        kept.reverse()

        seq = list(header)
        for chunk in kept:
            seq.extend(chunk)
        seq.extend(target_header)
        return seq
