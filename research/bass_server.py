#!/usr/bin/env python3
"""Real-time neural bass inference server for Dom in jamstate.

Serves our trained 5.36M Phase 2 controllable EncDec-CrossAttn checkpoint on GPU
(~18 ms/bar on NVIDIA GB10) via a lightweight stdlib HTTP JSON API:

  GET  /health    -> model status, device, parameter count
  POST /generate  -> accepts jamstate's last 1-4 bars of NoteEvents + upcoming bar
                     chord/level/style/movement and returns jamstate NoteEvent[] for bass.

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
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import torch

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
    TICKS_PER_BEAT,
    VEL_DECODE,
    fold_pitch,
)
from genre_dataset import build_genre_context  # noqa: E402
from tokenizer import gm_drum_to_role, quantize_dur, quantize_vel  # noqa: E402

log = logging.getLogger("jamstate.bass")

# Jamstate bass sample & 4-string fretboard range (E1=28 .. Bb3=58)
DOM_PITCH_MIN = 28
DOM_PITCH_MAX = 58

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


def parse_jamstate_chord(symbol: str | None) -> int:
    """Parse a jamstate chord symbol (e.g. 'Am7', 'D9', 'Bbmaj7', 'F#m7b5') into 0..25."""
    if not symbol or not isinstance(symbol, str):
        return CHORD_NONE
    s = symbol.strip()
    if not s or s.upper() in ("N", "N.C.", "NC", "NONE"):
        return CHORD_N
    # Drop slash bass for root quality parsing (or keep root)
    s = s.split("/", 1)[0].strip()
    m = _CHORD_RE.match(s)
    if not m:
        return CHORD_NONE
    root_name = (m.group(1) + m.group(2)).upper()
    pc = _NOTE_TO_PC.get(root_name)
    if pc is None:
        return CHORD_NONE
    qual = m.group(3).strip()
    # Minor if starts with 'm' (but NOT 'maj'), or '-', or 'dim'
    is_minor = (
        (qual.startswith("m") and not qual.lower().startswith("maj"))
        or qual.startswith("-")
        or qual.lower().startswith("dim")
    )
    return (12 + pc) if is_minor else pc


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
        if vel <= 0:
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
            # Human player's notes enter as OTHER (lead/solo) so Dom directly reacts to you!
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
) -> list[dict[str, Any]]:
    """Convert decoded REMI+ bass events into jamstate NoteEvent[] dicts."""
    beats_per_tick = float(bpb) / float(TICKS_PER_BAR)
    out: list[dict[str, Any]] = []
    for i, (pos, pitch, vb, db) in enumerate(events):
        start_beats = pos * beats_per_tick
        raw_dur_ticks = DUR_BINS[db]
        # Prevent monophonic overlap with the next note or trailing past bar end
        if i + 1 < len(events):
            gap = max(1, events[i + 1][0] - pos)
            raw_dur_ticks = min(raw_dur_ticks, gap)
        raw_dur_ticks = min(raw_dur_ticks, max(1, TICKS_PER_BAR - pos))
        dur_beats = max(0.12, raw_dur_ticks * beats_per_tick * 0.94)
        note = fold_pitch(pitch, DOM_PITCH_MIN, DOM_PITCH_MAX)
        out.append({
            "start": round(start_beats, 4),
            "dur": round(dur_beats, 4),
            "note": int(note),
            "vel": int(VEL_DECODE[vb]),
            "part": "bass",
        })
    return out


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

    def generate(self, req: dict[str, Any]) -> dict[str, Any]:
        t0 = time.perf_counter()
        bpb = int(req.get("bpb", 4))
        raw_bars = req.get("bars") or []
        model_bars = [jamstate_bar_to_model_bar(b, bpb=bpb) for b in raw_bars[-4:]]
        if not model_bars:
            model_bars = [{"drums": [], "bass": [], "guitar": [], "keys": [], "other": [], "chord": CHORD_N}]
        # Pad left to 4 bars if fewer than 4 bars have been played so far
        while len(model_bars) < 4:
            model_bars.insert(0, {"drums": [], "bass": [], "guitar": [], "keys": [], "other": [], "chord": CHORD_N})

        target_chord = parse_jamstate_chord(req.get("target_chord"))
        style = resolve_style(req.get("style"), req.get("genre"))

        energy_raw = req.get("energy", "AUTO")
        if energy_raw in (None, "AUTO", "auto"):
            energy = ENERGY_AUTO
        else:
            energy = max(0, min(3, int(energy_raw)))

        mov_raw = req.get("movement", "AUTO")
        if mov_raw in (None, "AUTO", "auto"):
            movement = MOVEMENT_AUTO
        else:
            movement = max(0, min(2, int(mov_raw)))

        temp_pos = float(req.get("temp_pos", 0.65))
        temp_pitch = float(req.get("temp_pitch", 0.95))
        cfg_scale = float(req.get("cfg_scale", 1.5))
        drop_bass_mode = "all" if req.get("cold_start") else "none"

        src_ids, dec_prefix = build_genre_context(
            self.tok,
            model_bars,
            target_chord=target_chord,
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
                target_chord=target_chord,
                style="GENERAL",
                energy=ENERGY_AUTO,
                movement=MOVEMENT_AUTO,
                drop_bass_mode=drop_bass_mode,
            )

        with self._lock:
            toks = self.model.generate_bar(
                src_ids,
                dec_prefix,
                self.tok,
                temp_pos=temp_pos,
                temp_pitch=temp_pitch,
                uncond_src_ids=uncond_src,
                uncond_dec_prefix=uncond_pref,
                cfg_scale=cfg_scale,
            )
            if self.device.type == "cuda":
                torch.cuda.synchronize()

        decoded = self.tok.decode_target_bass(toks)
        events = model_bass_to_jamstate_events(decoded, bpb=bpb)
        latency_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        return {
            "events": events,
            "latency_ms": latency_ms,
            "style": style,
            "energy": energy if energy != ENERGY_AUTO else "AUTO",
            "movement": movement if movement != MOVEMENT_AUTO else "AUTO",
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
                    "bar generated: %d notes | style=%s energy=%s mov=%s | %.1f ms",
                    len(res["events"]), res["style"], res["energy"], res["movement"], res["latency_ms"],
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
