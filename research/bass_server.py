#!/usr/bin/env python3
"""Real-time neural bass inference server for Dom in jamstate.

Serves our trained 5.36M Phase 2 controllable EncDec-CrossAttn checkpoint on GPU
(~18-25 ms/bar on NVIDIA GB10) via a lightweight stdlib HTTP JSON API:

  GET  /health    -> model status, device, parameter count
  POST /generate  -> accepts jamstate's last 1-4 bars of NoteEvents + upcoming bar
                     chord slot(s), level, style, and movement, returning jamstate
                     NoteEvent[] for bass.

Includes:
- Chord-slot-aware harmonic guidance so Dom nails beat-1 roots and stays consonant
  even when jamstate keys/guitar play rootless 9th/13th voicings or multi-chord bars.
- Level-calibrated energy & velocity scaling matching jamstate's GrooveGenerator dynamics.
- Non-empty guard so Dom never accidentally drops silent when bass is an active layer.

Usage:
  .venv/bin/python research/bass_server.py --port 8091
"""

from __future__ import annotations

import argparse
import json
import logging
import re
import sys
import threading
import time
from collections import defaultdict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import torch
import torch.nn.functional as F

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "phase2_genres"))
sys.path.append(str(ROOT / "bass_v2"))
sys.path.append(str(ROOT / "bass_mvp"))

from ctrl_models import ControllableEncDecBass, count_parameters  # noqa: E402
from ctrl_tokenizer import (  # noqa: E402
    BASS_PITCH_MAX,
    BASS_PITCH_MIN,
    CHORD_N,
    CHORD_NONE,
    ControllableRemiTokenizer,
    DUR_BINS,
    ENERGY_AUTO,
    MOVEMENT_AUTO,
    PITCH_MAX,
    PITCH_MIN,
    STYLES,
    TICKS_PER_BAR,
    VEL_DECODE,
    fold_pitch,
)
from genre_dataset import build_genre_context  # noqa: E402
from tokenizer import gm_drum_to_role, quantize_dur, quantize_vel  # noqa: E402

log = logging.getLogger("jamstate.bass")

# Jamstate bass sample & 4-string fretboard range (E1=28 .. Bb3=58)
DOM_PITCH_MIN = 28
DOM_PITCH_MAX = 58

# Matches jamstate GrooveGenerator dynamics across intensity levels 0..3
LEVEL_VEL_SCALE = [0.76, 0.90, 1.00, 1.09]

# Expressive base velocities per model VEL bin (0..3), calibrated to GrooveGenerator's
# bass range (ghost ~46-60, offbeat ~80, on-beat ~94, accent ~112)
BASS_VEL_BASE = [62, 82, 96, 110]

# Soft per-bar note density ceiling by jamstate level 0..3 (prevents 15-note machine-gun lock
# while still allowing natural fills on level 3)
LEVEL_SOFT_CAP = [4, 6, 8, 11]

# Clean straight-grid tick offsets within each 12-tick beat: 16ths (0,3,6,9) and triplets (0,4,8).
# Non-grid ticks (1,2,5,7,10,11) are raw MIDI humanization jitter that clash with Engine.feelBar().
_CLEAN_BEAT_TICKS = {0, 3, 4, 6, 8, 9}
_MIN_NOTE_GAP_TICKS = 3  # 1/16th note minimum spacing (prevents 1-tick double-trigger flams)

_NOTE_TO_PC = {
    "C": 0, "C#": 1, "DB": 1, "D": 2, "D#": 3, "EB": 3,
    "E": 4, "FB": 4, "E#": 5, "F": 5, "F#": 6, "GB": 6,
    "G": 7, "G#": 8, "AB": 8, "A": 9, "A#": 10, "BB": 10,
    "B": 11, "CB": 11, "B#": 0,
}

_CHORD_RE = re.compile(r"^([A-Ga-g])([#b]?)(.*)$")

_GENRE_TO_STYLE = {
    "funk": "FUNK",
    "blues-rock": "BLUES",
    "blues_rock": "BLUES",
    "blues": "BLUES",
    "jazz": "JAZZ",
    "rock": "ROCK",
    "metal": "METAL",
    "pop": "POP",
}


def _normalize_symbol(symbol: str | None) -> str:
    if not symbol or not isinstance(symbol, str):
        return ""
    return symbol.strip().replace("♭", "b").replace("♯", "#")


def parse_chord_details(symbol: str | None) -> dict[str, Any]:
    """Parse a jamstate chord symbol into model chord_id, bass root pc, chord tones, and scale tones."""
    s = _normalize_symbol(symbol)
    if not s or s.upper() in ("N", "N.C.", "NC", "NONE"):
        return {"chord_id": CHORD_N, "root": None, "bass": None, "chord_pcs": set(), "scale_pcs": set()}

    slash_bass: int | None = None
    if "/" in s:
        s, bass_part = s.split("/", 1)
        bm = _CHORD_RE.match(bass_part.strip())
        if bm:
            slash_bass = _NOTE_TO_PC.get((bm.group(1) + bm.group(2)).upper())

    m = _CHORD_RE.match(s.strip())
    if not m:
        return {"chord_id": CHORD_NONE, "root": None, "bass": None, "chord_pcs": set(), "scale_pcs": set()}

    root_name = (m.group(1) + m.group(2)).upper()
    pc = _NOTE_TO_PC.get(root_name)
    if pc is None:
        return {"chord_id": CHORD_NONE, "root": None, "bass": None, "chord_pcs": set(), "scale_pcs": set()}

    qual = m.group(3).strip()
    ql = qual.lower()
    is_dim = ql.startswith("dim") or "m7b5" in ql
    is_minor = (
        (qual.startswith("m") and not ql.startswith("maj"))
        or qual.startswith("-")
        or is_dim
    )
    is_dom = (not is_minor) and ("7" in ql or "9" in ql or "13" in ql) and ("maj" not in ql)

    chord_id = (12 + pc) if is_minor else pc
    bass_pc = slash_bass if slash_bass is not None else pc

    if is_dim:
        chord_intervals = {0, 3, 6, 10}
        scale_intervals = {0, 2, 3, 5, 6, 8, 10}
    elif is_minor:
        chord_intervals = {0, 3, 7, 10}
        # Natural minor / Dorian bass vocabulary (root, 2, b3, 4, 5, b6/6, b7)
        scale_intervals = {0, 2, 3, 5, 7, 8, 9, 10}
    elif is_dom:
        chord_intervals = {0, 4, 7, 10}
        # Mixolydian + blues b3 passing tone
        scale_intervals = {0, 2, 3, 4, 5, 7, 9, 10}
    else:
        chord_intervals = {0, 4, 7, 11}
        # Major / pentatonic + 6th
        scale_intervals = {0, 2, 4, 5, 7, 9, 11}

    chord_pcs = {(pc + iv) % 12 for iv in chord_intervals}
    if slash_bass is not None:
        chord_pcs.add(slash_bass)
    scale_pcs = {(pc + iv) % 12 for iv in scale_intervals}
    return {
        "chord_id": chord_id,
        "root": pc,
        "bass": bass_pc,
        "fifth": (pc + 7) % 12,
        "chord_pcs": chord_pcs,
        "scale_pcs": scale_pcs,
    }


def parse_jamstate_chord(symbol: str | None) -> int:
    return int(parse_chord_details(symbol)["chord_id"])


def resolve_style(style_req: str | None, genre_id: str | None) -> str:
    if style_req and style_req.upper() in STYLES:
        return style_req.upper()
    if genre_id:
        g = genre_id.lower().strip()
        if g in _GENRE_TO_STYLE:
            return _GENRE_TO_STYLE[g]
        for k, v in _GENRE_TO_STYLE.items():
            if k in g:
                return v
    return "GENERAL"


def map_jamstate_level_to_energy(level: int | None, energy_raw: Any, has_drums: bool = True) -> int:
    """Map jamstate intensity level (0..3) onto model <ENERGY:1..3>.

    Jamstate level 0 is soft/intimate (NOT muted — muting uses drop_layer('bass')),
    and level 1 is a standard intro/verse groove (4-6 notes/bar in funk/rock), so we
    shift up by 1 vs raw Slakh energy buckets (where energy=0 means silence/whole-note).
    When drums drop out at level 1 (e.g. a breakdown), step down to energy=1 so Dom
    opens up with longer, sparser notes.
    """
    if energy_raw not in (None, "AUTO", "auto"):
        return max(0, min(3, int(energy_raw)))
    if level is None:
        return ENERGY_AUTO
    lv = max(0, min(3, int(level)))
    if lv == 1 and not has_drums:
        return 1
    return [1, 2, 2, 3][lv]


def analyze_bass_history(real_bars: list[dict[str, Any]], energy: int, level: int) -> dict[str, Any]:
    """Detect autoregressive rhythm-grid lock or energy/density mismatch in Dom's recent bars."""
    bass_bars = [b["bass"] for b in real_bars if b.get("bass")]
    if not bass_bars:
        return {
            "rhythm_streak": 0,
            "locked_positions": set(),
            "mean_notes": 0.0,
            "energy_mismatch": False,
        }

    def onset_set(bar_bass: list[tuple[int, int, int, int]]) -> set[int]:
        return {ev[0] for ev in bar_bass}

    last_onsets = onset_set(bass_bars[-1])
    streak = 1
    for prev in reversed(bass_bars[:-1]):
        ps = onset_set(prev)
        union = last_onsets | ps
        inter = last_onsets & ps
        jaccard = (len(inter) / len(union)) if union else 1.0
        if jaccard >= 0.85:
            streak += 1
        else:
            break

    recent_counts = [len(b) for b in bass_bars[-2:]]
    mean_notes = sum(recent_counts) / len(recent_counts)

    # Check if Dom's recent bass density contradicts the requested level/energy
    soft_cap = LEVEL_SOFT_CAP[max(0, min(3, level))]
    mismatch = False
    if energy == 0 and mean_notes >= 3.0:
        mismatch = True
    elif energy == 1 and mean_notes >= 5.5:
        mismatch = True
    elif energy == 2 and (mean_notes > soft_cap + 1.5 or mean_notes <= 2.5):
        mismatch = True
    elif energy == 3 and (mean_notes <= 4.5 or mean_notes >= 12.5):
        mismatch = True

    return {
        "rhythm_streak": streak,
        "locked_positions": last_onsets if streak >= 3 else set(),
        "mean_notes": mean_notes,
        "energy_mismatch": mismatch,
    }


def jamstate_bar_to_model_bar(raw_bar: dict[str, Any], bpb: int = 4) -> dict[str, Any]:
    """Convert one bar of jamstate NoteEvents into the tokenizer's quantized bar dict."""
    scale = TICKS_PER_BAR / float(max(bpb, 1))
    drums_map: dict[tuple[int, int], int] = {}
    bass_raw: dict[int, list[tuple[int, int, int]]] = defaultdict(list)
    pitched_maps: dict[str, dict[tuple[int, int], tuple[int, int]]] = {
        "GUITAR": {},
        "KEYS": {},
        "OTHER": {},
    }

    for ev in raw_bar.get("events", []):
        part = str(ev.get("part", ""))
        start = float(ev.get("start", 0.0))
        dur = max(0.05, float(ev.get("dur", 0.25)))
        pitch = int(ev.get("note", 0))
        vel = int(ev.get("vel", 90))
        if vel <= 0 or pitch < 0:  # -1 is a muted strum on an audio input (ADR-0023): no pitch for Dom to follow
            continue

        pos = int(round(start * scale))
        if pos < 0:
            pos = 0
        if pos >= TICKS_PER_BAR:
            continue
        q_dur = max(1, min(TICKS_PER_BAR, int(round(dur * scale))))
        vb = quantize_vel(vel)
        db = quantize_dur(q_dur)

        if part in ("drums", "percussion"):
            d_role = gm_drum_to_role(pitch)
            key = (pos, d_role)
            if key not in drums_map or vb > drums_map[key]:
                drums_map[key] = vb
        elif part == "bass":
            p = fold_pitch(pitch, BASS_PITCH_MIN, BASS_PITCH_MAX)
            bass_raw[pos].append((p, vb, q_dur))
        elif part == "guitar":
            p = fold_pitch(pitch, PITCH_MIN, PITCH_MAX)
            prev = pitched_maps["GUITAR"].get((pos, p))
            if prev is None or vb > prev[0]:
                pitched_maps["GUITAR"][(pos, p)] = (vb, db)
        elif part in ("chords", "pad"):
            p = fold_pitch(pitch, PITCH_MIN, PITCH_MAX)
            prev = pitched_maps["KEYS"].get((pos, p))
            if prev is None or vb > prev[0]:
                pitched_maps["KEYS"][(pos, p)] = (vb, db)
        elif part == "player":
            p = fold_pitch(pitch, PITCH_MIN, PITCH_MAX)
            prev = pitched_maps["OTHER"].get((pos, p))
            if prev is None or vb > prev[0]:
                pitched_maps["OTHER"][(pos, p)] = (vb, db)

    drums = sorted([(pos, r, vb) for (pos, r), vb in drums_map.items()])
    bass_positions = sorted(bass_raw.keys())
    bass = []
    for i, pos in enumerate(bass_positions):
        cands = bass_raw[pos]
        cands.sort(key=lambda x: (x[0], -x[1]))
        p, vb, raw_d = cands[0]
        if i + 1 < len(bass_positions):
            raw_d = min(raw_d, max(1, bass_positions[i + 1] - pos))
        bass.append((pos, p, vb, quantize_dur(raw_d)))

    return {
        "drums": drums,
        "bass": bass,
        "guitar": sorted([(pos, p, vb, db) for (pos, p), (vb, db) in pitched_maps["GUITAR"].items()]),
        "keys": sorted([(pos, p, vb, db) for (pos, p), (vb, db) in pitched_maps["KEYS"].items()]),
        "other": sorted([(pos, p, vb, db) for (pos, p), (vb, db) in pitched_maps["OTHER"].items()]),
        "chord": parse_jamstate_chord(raw_bar.get("chord")),
    }


def model_bass_to_jamstate_events(
    events: list[tuple[int, int, int, int]],
    bpb: int = 4,
    level: int = 2,
    slot_starts: set[int] | None = None,
) -> list[dict[str, Any]]:
    """Convert decoded REMI+ bass events into level-calibrated, dynamically shaped jamstate NoteEvents."""
    beats_per_tick = float(bpb) / float(TICKS_PER_BAR)
    lv = max(0, min(3, int(level)))
    vel_scale = LEVEL_VEL_SCALE[lv]
    starts = slot_starts or {0}
    seen_slot_starts: set[int] = set()
    out: list[dict[str, Any]] = []

    for i, (pos, pitch, vb, db) in enumerate(events):
        start_beats = pos * beats_per_tick
        raw_dur_ticks = DUR_BINS[db]
        gap_next = (events[i + 1][0] - pos) if (i + 1 < len(events)) else (TICKS_PER_BAR - pos)
        if i + 1 < len(events):
            raw_dur_ticks = min(raw_dur_ticks, max(1, gap_next))
        raw_dur_ticks = min(raw_dur_ticks, max(1, TICKS_PER_BAR - pos))
        dur_beats = max(0.14, raw_dur_ticks * beats_per_tick * 0.92)
        note = fold_pitch(pitch, DOM_PITCH_MIN, DOM_PITCH_MAX)

        # Preserve model's velocity bin while sculpting realistic intra-bar bassist phrasing:
        # strong "one" & chord-change downbeats, solid backbeats, bouncy syncopations, tucked 16ths.
        base_v = BASS_VEL_BASE[max(0, min(3, vb))]

        # Check whether this note anchors beat 1 or a mid-bar chord change
        is_chord_anchor = False
        for st in starts:
            if st not in seen_slot_starts and 0 <= pos - st <= 3:
                is_chord_anchor = True
                seen_slot_starts.add(st)
                break

        if pos == 0 or is_chord_anchor:
            metric_adj = 12
        elif pos == 24:  # Beat 3
            metric_adj = 6
        elif pos in (12, 36):  # Beats 2 & 4
            metric_adj = 2
        elif pos % 12 == 6:  # Off-beat 8th ("and" of the beat)
            metric_adj = -5
        elif pos % 6 != 0:  # 16th-note / triplet syncopation or pickup
            metric_adj = -11
        else:
            metric_adj = -2

        # Phrasing dynamics: short ghost pickups sit underneath; octave pops & approach walks lift
        phrase_adj = 0
        if gap_next <= 3 and dur_beats <= 0.26 and not is_chord_anchor:
            phrase_adj -= 7
        elif i > 0 and (note - fold_pitch(events[i - 1][1], DOM_PITCH_MIN, DOM_PITCH_MAX)) >= 7:
            phrase_adj += 6
        elif pos >= 42 and i == len(events) - 1:
            # Subtle pickup push into next bar's downbeat
            phrase_adj += 3

        shaped = (base_v + metric_adj + phrase_adj) * vel_scale
        scaled_vel = int(round(max(44, min(116, shaped))))
        out.append({
            "start": round(start_beats, 4),
            "dur": round(dur_beats, 4),
            "note": int(note),
            "vel": scaled_vel,
            "part": "bass",
        })
    return out


def _sample_biased(
    logits: torch.Tensor,
    allowed_ids: list[int],
    temperature: float,
    top_p: float,
    bias: torch.Tensor | None = None,
) -> int:
    sub = logits[allowed_ids].float()
    if bias is not None:
        sub = sub + bias.to(sub.device)
    if temperature <= 1e-4:
        return allowed_ids[int(torch.argmax(sub).item())]
    sub = sub / temperature
    probs = F.softmax(sub, dim=-1)
    if top_p < 1.0:
        sorted_probs, sorted_idx = torch.sort(probs, descending=True)
        cdf = torch.cumsum(sorted_probs, dim=-1)
        keep = cdf - sorted_probs <= top_p
        sorted_probs = sorted_probs * keep.float()
        sorted_probs = sorted_probs / sorted_probs.sum().clamp_min(1e-8)
        choice_sorted = int(torch.multinomial(sorted_probs, 1).item())
        choice = int(sorted_idx[choice_sorted].item())
    else:
        choice = int(torch.multinomial(probs, 1).item())
    return allowed_ids[choice]


class BassInferenceEngine:
    def __init__(self, ckpt_path: Path, device_str: str = "auto") -> None:
        if device_str == "auto":
            self.device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
        else:
            self.device = torch.device(device_str)
        self.tok = ControllableRemiTokenizer()
        ckpt = torch.load(ckpt_path, map_location=self.device, weights_only=False)
        self.model = ControllableEncDecBass(self.tok.vocab_size).to(self.device)
        self.model.load_state_dict(ckpt["state_dict"])
        self.model.eval()
        if self.device.type == "cuda":
            self.model = self.model.to(torch.bfloat16)
        self.n_params = count_parameters(self.model)
        self.model_name = str(ckpt.get("arch", ckpt_path.parent.name))
        self.ckpt_path = str(ckpt_path)
        self._bass_pitches = [self.tok.pitch_id_to_val[tid] for tid in self.tok.bass_pitch_token_ids]
        self._lock = threading.Lock()
        self._warmup()

    def _warmup(self) -> None:
        dummy_bar = {"drums": [(0, 0, 2), (12, 1, 2)], "bass": [(0, 36, 2, 6)], "guitar": [], "keys": [(0, 60, 2, 6)], "other": [], "chord": 0}
        with self._lock:
            for _ in range(2):
                src, pref = build_genre_context(self.tok, [dummy_bar] * 4, 0, style="FUNK", energy=2, movement=MOVEMENT_AUTO)
                self.model.generate_bar(src, pref, self.tok)
            if self.device.type == "cuda":
                torch.cuda.synchronize()

    def _chord_pitch_bias(self, chord_info: dict[str, Any], is_slot_downbeat: bool, is_last_beat: bool) -> torch.Tensor:
        """Build a musical harmonic prior over bass_pitch_token_ids.

        Prevents wrong-key clams when jamstate keys/guitar use rootless voicings while
        preserving the model's learned rhythms, octaves, fifths, and approach walk-ups.
        """
        bias = torch.zeros(len(self._bass_pitches), dtype=torch.float32)
        bass_pc = chord_info.get("bass")
        if bass_pc is None:
            return bias
        chord_pcs = chord_info["chord_pcs"]
        scale_pcs = chord_info["scale_pcs"]
        fifth = chord_info.get("fifth")

        for i, midi_p in enumerate(self._bass_pitches):
            pc = midi_p % 12
            # Gentle register preference for Dom's sweet spot (E1..G3, MIDI 28..55)
            reg_pen = -1.5 if midi_p > DOM_PITCH_MAX else 0.0
            if is_slot_downbeat:
                # Anchor chord changes strongly on the chord's bass/root (or 5th)
                if pc == bass_pc:
                    bias[i] = 3.2 + reg_pen
                elif pc == fifth:
                    bias[i] = 1.0 + reg_pen
                elif pc in chord_pcs:
                    bias[i] = 0.0 + reg_pen
                else:
                    bias[i] = -4.5 + reg_pen
            elif is_last_beat:
                # Encourage musical approach walk-ups / fifths / flat-7ths on beat 4!
                if pc == bass_pc:
                    bias[i] = 0.8 + reg_pen
                elif pc in chord_pcs:
                    bias[i] = 1.2 + reg_pen
                elif pc in scale_pcs:
                    bias[i] = 0.8 + reg_pen
                else:
                    bias[i] = -1.2 + reg_pen
            else:
                # Non-downbeat groove notes: let fifths, thirds, and chord tones shine alongside root
                if pc == bass_pc:
                    bias[i] = 1.1 + reg_pen
                elif pc in chord_pcs:
                    bias[i] = 1.3 + reg_pen
                elif pc in scale_pcs:
                    bias[i] = 0.5 + reg_pen
                else:
                    bias[i] = -2.8 + reg_pen
        return bias

    def _generate_guided(
        self,
        src_ids: list[int],
        dec_prefix: list[int],
        slot_specs: list[tuple[int, int, dict[str, Any]]],
        temp_pos: float,
        temp_pitch: float,
        temp_vel: float,
        temp_dur: float,
        top_p: float,
        min_notes: int,
        max_notes: int,
        soft_max_notes: int,
        locked_positions: set[int] | None,
        lock_penalty: float,
        downbeat_boost: float,
        allow_16th_chug: bool,
        uncond_src_ids: list[int] | None,
        uncond_dec_prefix: list[int] | None,
        cfg_scale: float,
    ) -> list[int]:
        tok = self.tok
        device = self.device
        use_cfg = (cfg_scale > 1.001) and (uncond_src_ids is not None) and (uncond_dec_prefix is not None)

        if use_cfg:
            src = torch.tensor([src_ids, uncond_src_ids], dtype=torch.long, device=device)
            pref = torch.tensor([dec_prefix, uncond_dec_prefix], dtype=torch.long, device=device)
        else:
            src = torch.tensor([src_ids], dtype=torch.long, device=device)
            pref = torch.tensor([dec_prefix], dtype=torch.long, device=device)

        mem = self.model.encode(src, src_pad_mask=None)
        cross_kvs = [layer.cross_attn.project_kv(mem) for layer in self.model.dec_layers]
        self_caches = [None for _ in self.model.dec_layers]

        h = self.model.tok_emb(pref)
        for i, layer in enumerate(self.model.dec_layers):
            h, self_caches[i] = layer(
                h, mem, self.model.rope, mem_pad_mask=None, self_kv_cache=None, cross_kv_cache=cross_kvs[i], offset=0
            )
        rl = self.model.lm_head(self.model.dec_norm(h[:, -1, :]))
        logits = (rl[1] + cfg_scale * (rl[0] - rl[1])) if use_cfg else rl[0]
        offset = pref.shape[1]

        def step_fn(next_id: int, cur_off: int) -> torch.Tensor:
            t = torch.tensor([[next_id], [next_id]] if use_cfg else [[next_id]], dtype=torch.long, device=device)
            hh = self.model.tok_emb(t)
            for i, layer in enumerate(self.model.dec_layers):
                hh, self_caches[i] = layer(
                    hh, mem, self.model.rope, mem_pad_mask=None, self_kv_cache=self_caches[i], cross_kv_cache=cross_kvs[i], offset=cur_off
                )
            r = self.model.lm_head(self.model.dec_norm(hh[:, -1, :]))
            return (r[1] + cfg_scale * (r[0] - r[1])) if use_cfg else r[0]

        def slot_for_pos(pos: int) -> tuple[int, dict[str, Any]]:
            for st_tick, end_tick, info in slot_specs:
                if st_tick <= pos < end_tick:
                    return st_tick, info
            return slot_specs[-1][0], slot_specs[-1][2]

        generated: list[int] = []
        last_pos = -1
        consec_16ths = 0
        notes = 0
        seen_slots: set[int] = set()

        while notes < max_notes:
            min_next_pos = 0 if last_pos < 0 else (last_pos + _MIN_NOTE_GAP_TICKS)
            valid_pos = [tok.pos_ids[p] for p in range(min_next_pos, len(tok.pos_ids))]
            if not valid_pos:
                break
            # Enforce min_notes (never go accidentally silent when bass is an active layer)
            allowed_pos = valid_pos if notes < min_notes else ([tok.eos_id] + valid_pos)
            pos_bias = torch.zeros(len(allowed_pos), dtype=torch.float32)
            need_eos_boost = notes >= soft_max_notes and notes >= min_notes
            if need_eos_boost and allowed_pos[0] == tok.eos_id:
                # Gentle progressive nudge toward EOS past the level's soft density cap
                pos_bias[0] = 0.85 * (notes - soft_max_notes + 1)
            for idx_a, a_tid in enumerate(allowed_pos):
                if a_tid == tok.eos_id:
                    continue
                p_val = tok.pos_id_to_val[a_tid]
                b = 0.0
                # Keep straight-grid rhythms crisp (Engine.feelBar adds swing & humanize cleanly)
                if (p_val % 12) not in _CLEAN_BEAT_TICKS:
                    b -= 1.6
                # Anchor "the ONE" cleanly on section changes & fresh grooves
                if notes == 0 and p_val == 0 and downbeat_boost > 0.0:
                    b += downbeat_boost
                # Allow funky 2-3 note 16th bursts/pickups, but prevent robotic straight-16th walls
                # (except in METAL where 16th-note chugs are idiomatic)
                if not allow_16th_chug and consec_16ths >= 2 and last_pos >= 0 and (p_val - last_pos) == 3:
                    b -= 2.8 + 1.5 * (consec_16ths - 2)
                # Never penalize beat 1 (pos 0) when breaking an exact rhythm lock
                if locked_positions and lock_penalty > 0.0 and p_val != 0 and p_val in locked_positions:
                    b -= lock_penalty
                if b != 0.0:
                    pos_bias[idx_a] = b
            tid = _sample_biased(logits, allowed_pos, temp_pos, top_p, bias=pos_bias)
            generated.append(tid)
            if tid == tok.eos_id:
                break
            pos = tok.pos_id_to_val[tid]
            if last_pos >= 0 and (pos - last_pos) == 3:
                consec_16ths += 1
            else:
                consec_16ths = 0
            last_pos = pos
            logits = step_fn(tid, offset)
            offset += 1

            # Chord-slot-aware pitch sampling
            slot_start, chord_info = slot_for_pos(pos)
            max_anchor_off = 12 if len(slot_specs) > 1 else 9
            is_slot_downbeat = (slot_start not in seen_slots) and (pos - slot_start <= max_anchor_off)
            seen_slots.add(slot_start)
            is_last_beat = pos >= 36
            p_bias = self._chord_pitch_bias(chord_info, is_slot_downbeat=is_slot_downbeat, is_last_beat=is_last_beat)
            p_temp = min(temp_pitch, 0.45) if is_slot_downbeat else temp_pitch

            tid = _sample_biased(logits, tok.bass_pitch_token_ids, p_temp, top_p, bias=p_bias)
            generated.append(tid)
            logits = step_fn(tid, offset)
            offset += 1

            tid = _sample_biased(logits, tok.vel_ids, temp_vel, top_p)
            generated.append(tid)
            logits = step_fn(tid, offset)
            offset += 1

            tid = _sample_biased(logits, tok.dur_ids, temp_dur, top_p)
            generated.append(tid)
            logits = step_fn(tid, offset)
            offset += 1
            notes += 1

        if not generated or generated[-1] != tok.eos_id:
            generated.append(tok.eos_id)
        return generated

    def generate(self, req: dict[str, Any]) -> dict[str, Any]:
        t0 = time.perf_counter()
        bpb = int(req.get("bpb", 4))
        raw_bars = req.get("bars") or []
        real_bars = [jamstate_bar_to_model_bar(b, bpb=bpb) for b in raw_bars[-4:]]
        model_bars = list(real_bars)
        if not model_bars:
            model_bars = [{"drums": [], "bass": [], "guitar": [], "keys": [], "other": [], "chord": CHORD_N}]
        # If fewer than 4 bars played so far, repeat the earliest real bar instead of padding
        # with empty silence bars (which triggers silence-drop!)
        while len(model_bars) < 4:
            model_bars.insert(0, model_bars[0])

        # Parse multi-chord bar slots if provided, otherwise single target_chord
        raw_slots = req.get("target_slots")
        slot_specs: list[tuple[int, int, dict[str, Any]]] = []
        if isinstance(raw_slots, list) and raw_slots:
            scale = TICKS_PER_BAR / float(max(bpb, 1))
            for sl in raw_slots:
                st = max(0, int(round(float(sl.get("start", 0.0)) * scale)))
                dur = max(1, int(round(float(sl.get("dur", bpb)) * scale)))
                info = parse_chord_details(sl.get("symbol"))
                slot_specs.append((st, min(TICKS_PER_BAR, st + dur), info))
            slot_specs.sort(key=lambda x: x[0])
        if not slot_specs:
            info = parse_chord_details(req.get("target_chord"))
            slot_specs = [(0, TICKS_PER_BAR, info)]

        primary_chord_id = slot_specs[0][2]["chord_id"]
        style = resolve_style(req.get("style"), req.get("genre"))

        level = max(0, min(3, int(req.get("level", 1)) if req.get("level") is not None else 1))
        has_drums = bool(req.get("has_drums", any(bool(b.get("drums")) for b in real_bars[-1:])))
        energy = map_jamstate_level_to_energy(level, req.get("energy"), has_drums=has_drums)

        section_change = bool(req.get("section_change", False))
        phrase_turnaround = bool(req.get("phrase_turnaround", False))
        drums_changed = bool(req.get("drums_changed", False))
        level_delta = int(req.get("level_delta", 0) or 0)

        mov_raw = req.get("movement", "AUTO")
        if mov_raw in (None, "AUTO", "auto"):
            # Musical movement curve: level 0->AUTO, level 1->fifths/octaves, level 2+ or turnaround->walking/fills
            if phrase_turnaround and level >= 1:
                movement = 2
            elif level >= 2:
                movement = 2
            elif level == 1:
                movement = 1
            else:
                movement = MOVEMENT_AUTO
        else:
            movement = max(0, min(2, int(mov_raw)))

        hist = analyze_bass_history(real_bars, energy=energy, level=level)
        rhythm_streak = hist["rhythm_streak"]
        locked_positions: set[int] = hist["locked_positions"]
        energy_mismatch = hist["energy_mismatch"]

        base_temp_pos = float(req.get("temp_pos", 0.65))
        temp_pitch = float(req.get("temp_pitch", 0.78))
        cfg_scale = float(req.get("cfg_scale", 1.35))

        # Choose in-distribution self-history dropout mode (model trained on 28% all / 10% half / 10% last)
        # to keep tight groove inside phrases while breaking rhythm lock on transitions & streaks.
        lock_penalty = 0.0
        temp_pos = base_temp_pos
        downbeat_boost = 0.75
        if req.get("cold_start") or section_change or drums_changed or energy_mismatch or level_delta < 0:
            drop_bass_mode = "all"
            temp_pos = max(base_temp_pos, 0.72)
            downbeat_boost = 1.6 if (section_change or drums_changed) else 1.1
            if locked_positions:
                lock_penalty = 0.75
        elif rhythm_streak >= 4:
            drop_bass_mode = "all"
            temp_pos = max(base_temp_pos, 0.75)
            downbeat_boost = 1.2
            lock_penalty = 0.90
        elif rhythm_streak == 3:
            drop_bass_mode = "half"
            temp_pos = max(base_temp_pos, 0.72)
            lock_penalty = 0.65
        elif phrase_turnaround or level_delta > 0:
            drop_bass_mode = "last"
            temp_pos = max(base_temp_pos, 0.70)
        else:
            drop_bass_mode = "none"

        soft_max_notes = LEVEL_SOFT_CAP[level]
        if level == 1 and not has_drums:
            soft_max_notes = 5

        src_ids, dec_prefix = build_genre_context(
            self.tok,
            model_bars,
            target_chord=primary_chord_id,
            style=style,
            energy=energy,
            movement=movement,
            drop_bass_mode=drop_bass_mode,
        )
        uncond_src = uncond_pref = None
        if cfg_scale > 1.001 and (style != "GENERAL" or energy != ENERGY_AUTO or movement != MOVEMENT_AUTO):
            uncond_src, uncond_pref = build_genre_context(
                self.tok,
                model_bars,
                target_chord=primary_chord_id,
                style="GENERAL",
                energy=ENERGY_AUTO,
                movement=MOVEMENT_AUTO,
                drop_bass_mode=drop_bass_mode,
            )

        with self._lock, torch.no_grad():
            toks = self._generate_guided(
                src_ids=src_ids,
                dec_prefix=dec_prefix,
                slot_specs=slot_specs,
                temp_pos=temp_pos,
                temp_pitch=temp_pitch,
                temp_vel=0.95,
                temp_dur=0.85,
                top_p=0.88,
                min_notes=1,
                max_notes=16,
                soft_max_notes=soft_max_notes,
                locked_positions=locked_positions,
                lock_penalty=lock_penalty,
                downbeat_boost=downbeat_boost,
                allow_16th_chug=(style == "METAL"),
                uncond_src_ids=uncond_src,
                uncond_dec_prefix=uncond_pref,
                cfg_scale=cfg_scale,
            )
            if self.device.type == "cuda":
                torch.cuda.synchronize()

        decoded = self.tok.decode_target_bass(toks)
        slot_starts = {st for st, _, _ in slot_specs}
        events = model_bass_to_jamstate_events(decoded, bpb=bpb, level=level, slot_starts=slot_starts)
        latency_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        return {
            "events": events,
            "latency_ms": latency_ms,
            "style": style,
            "energy": energy if energy != ENERGY_AUTO else "AUTO",
            "movement": movement if movement != MOVEMENT_AUTO else "AUTO",
            "drop_mode": drop_bass_mode,
            "rhythm_streak": rhythm_streak,
            "model": self.model_name,
        }


def make_handler(engine: BassInferenceEngine) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        server_version = "jamstate-bass"

        def log_message(self, fmt: str, *args: Any) -> None:
            log.debug("%s %s", self.address_string(), fmt % args)

        def _json(self, status: int, body: Any) -> None:
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.send_header("cache-control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self) -> None:
            path = self.path.split("?", 1)[0]
            if path == "/health":
                return self._json(200, {
                    "ok": True,
                    "model": engine.model_name,
                    "params": engine.n_params,
                    "device": str(engine.device),
                    "styles": STYLES,
                })
            return self._json(404, {"error": "not found"})

        def do_POST(self) -> None:
            path = self.path.split("?", 1)[0]
            if path != "/generate":
                return self._json(404, {"error": "not found"})
            try:
                n = int(self.headers.get("content-length") or 0)
                if n > 256 * 1024:
                    return self._json(413, {"error": "request too large"})
                req = json.loads(self.rfile.read(n) or b"{}")
                res = engine.generate(req)
                log.info(
                    "bar generated: %d notes | ch=%s style=%s energy=%s mov=%s drop=%s streak=%d | %.1f ms",
                    len(res["events"]), req.get("target_chord"), res["style"], res["energy"], res["movement"],
                    res.get("drop_mode", "none"), res.get("rhythm_streak", 0), res["latency_ms"],
                )
                return self._json(200, res)
            except Exception as e:
                log.exception("generation error")
                return self._json(500, {"error": str(e)})

    return Handler


def main() -> None:
    ap = argparse.ArgumentParser(description="Jamstate neural bass inference server for Dom")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8091)
    ap.add_argument(
        "--checkpoint",
        type=Path,
        default=Path("research/runs/encdec_phase2_genres/best.pt"),
    )
    ap.add_argument("--device", default="auto", choices=["auto", "cuda", "cpu"])
    ap.add_argument("-v", "--verbose", action="store_true")
    args = ap.parse_args()

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
    )
    engine = BassInferenceEngine(args.checkpoint, device_str=args.device)
    httpd = ThreadingHTTPServer((args.host, args.port), make_handler(engine))
    httpd.daemon_threads = True
    log.info(
        "jamstate neural bass server (%s, %s params on %s) on http://%s:%d",
        engine.model_name, f"{engine.n_params:,}", engine.device, args.host, args.port,
    )
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
