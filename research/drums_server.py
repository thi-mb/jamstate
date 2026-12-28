#!/usr/bin/env python3
"""Neural drummer for jamstate: June on http://127.0.0.1:8092.

  GET  /health
  POST /generate   the last bars as jamstate NoteEvents, and the versions wanted of the next one
                   (level, feel, cymbal, fill, crash) -> drums for each version, written together in one batch.

Notes are on the straight grid: the engine adds swing and humanize. June is only told that the song swings.

Usage: .venv/bin/python research/drums_server.py --port 8092
"""

from __future__ import annotations

import argparse
import json
import logging
import math
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import numpy as np
import torch

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "june_drums"))
import kit  # noqa: E402
from kit import AUTO, BACKBEAT, D, JAMSTATE_TO_KIT, KIT_GM, N_DRUMS, N_SLOTS, SLOT_TICKS  # noqa: E402
from model import load_june  # noqa: E402

log = logging.getLogger("jamstate.drums")

GENRE_STYLE = {"funk": "FUNK", "blues": "BLUES", "jazz": "JAZZ", "rock": "ROCK", "metal": "METAL", "pop": "POP", "latin": "LATIN"}
UNPITCHED = -1  # a muted strum on an audio input (ADR-0023): a hit like any other to June, who hears no pitches
ROLE_OF = {"bass": "BASS", "guitar": "GUITAR", "chords": "KEYS", "pad": "KEYS", "player": "LEAD"}
FEEL = {"normal": 0, "half_time": 1, "double_time": 2}
# Asked for a fill in a busy, loud bar, June rolls on the snare more than real drummers do. In a fill bar the density and
# loudness are left to her and the toms get a nudge (log-odds), which brings toms to the 57% of fills that have them on record.
TOM_NUDGE = np.array([0.7 * (d in kit.TOMS) for d in range(N_DRUMS)])
# Loud and left to herself, June adds snare hits to her own last bar until every bar is a solo. Outside fills the parts she
# learned from have 2.5 loud snare and tom hits a bar, and one bar in twenty has more than five: past the fourth, each is held back harder.
CROWDED = 4
SNARES_TOMS = np.array([float(d in kit.TOMS or d in BACKBEAT) for d in range(N_DRUMS)])
TRIES = {"normal": 2, "half_time": 4, "double_time": 4}
# Left alone on a vamp, June copies herself for dozens of bars. After four bars on one kick and backbeat pattern, or eight on a
# two-bar one, she remembers only her last bar, has more and bolder tries, and a bar that varies the pattern without leaving it wins a draw.
SETTLED = 4
SETTLED_TRIES = 6
SETTLED_HEAT = 1.4  # times the usual temperatures
TRIPLETS = np.array([SLOT_TICKS[s] % 12 in (4, 8) for s in range(N_SLOTS)])
# The loudness the band is mixed around: how hard the rule-based June plays at each level, on average (groove.ts).
# June keeps her own accents; only the average of each instrument is moved toward these.
MIX = {
    "backbeat": (72, 92, 101, 106),
    "kick": (68, 78, 86, 91),
    "cymbal": (52, 68, 75, 88),
}
JAZZ_MIX = {"backbeat": (68, 75, 80, 88), "kick": (34, 38, 44, 56), "cymbal": (54, 70, 78, 90)}
FAMILY = {**{d: "backbeat" for d in BACKBEAT}, D["kick"]: "kick", **{D[c]: "cymbal" for c in ("hat", "openHat", "ride", "bell")}}


MAX_BODY = 256 * 1024
# Longer than the page waits for a bar: an answer after this is no use to anyone.
MAX_WAIT_S = 1.5


class Busy(Exception):
    """Other bars are being written, and this one would come too late."""


def number(x: Any, name: str, lo: float, hi: float) -> float:
    if isinstance(x, bool) or not isinstance(x, (int, float)) or not math.isfinite(x) or not lo <= x <= hi:
        raise ValueError(f"{name} must be a number from {lo:g} to {hi:g}")
    return float(x)


def listed(x: Any, name: str, most: int) -> list:
    if x is None:
        return []
    if not isinstance(x, list) or len(x) > most or not all(isinstance(i, dict) for i in x):
        raise ValueError(f"{name} must be a list of at most {most} objects")
    return x


def one_of(x: Any, name: str, allowed: tuple) -> Any:
    if x not in allowed or isinstance(x, bool) != isinstance(allowed[0], bool):
        raise ValueError(f"{name} must be one of {', '.join(map(str, allowed))}")
    return x


def check(req: Any) -> dict[str, Any]:
    """The request with everything in range, or a ValueError that says what isn't."""
    if not isinstance(req, dict):
        raise ValueError("the request must be an object")
    if number(req.get("bpb", 4), "bpb", 1, 16) != 4:
        raise ValueError("June plays 4/4")
    swing = req.get("swing") or {}
    if not isinstance(swing, dict):
        raise ValueError("swing must be an object")
    amount, unit = number(swing.get("amount", 0), "swing.amount", 0, 1), one_of(swing.get("unit", 8), "swing.unit", (8, 16))
    for k in ("genre", "style"):
        if not isinstance(req.get(k), (str, type(None))):
            raise ValueError(f"{k} must be a string")
    bars = []
    for b in listed(req.get("bars"), "bars", 16)[-2 * SETTLED :]:
        events = [
            {"start": number(e.get("start"), "event start", -8, 64), "note": int(number(e.get("note"), "event note", UNPITCHED, 127)), "vel": number(e.get("vel"), "event vel", 0, 127), "part": str(e.get("part", ""))}
            for e in listed(b.get("events"), "events", 2000)
        ]
        bars.append({"events": events, "swing": number(b.get("swing", amount), "bar swing", 0, 1)})
    versions = [
        {
            "level": int(number(v.get("level", 1), "level", 0, 3)), "feel": one_of(v.get("feel", "normal"), "feel", tuple(FEEL)), "cymbal": one_of(v.get("cymbal", "hat"), "cymbal", ("hat", "ride")),
            "fill": one_of(v.get("fill", 0), "fill", (0, 1, 2)), "crash": one_of(v.get("crash", False), "crash", (False, True)),
        }
        for v in listed(req.get("versions"), "versions", 8)
    ] or [{"level": 1, "feel": "normal", "cymbal": "hat", "fill": 0, "crash": False}]
    return {
        "bars": bars, "versions": versions, "genre": req.get("genre"), "style": req.get("style"), "amount": amount, "unit": unit, "bpm": number(req.get("bpm", 110), "bpm", 20, 400), "new_section": bool(req.get("new_section")),
        "cfg": number(req.get("cfg", 1.5), "cfg", 0, 5), **{k: number(req.get(k, d), k, 0.05, 3) for k, d in (("temp_pos", 0.8), ("temp_hit", 0.8), ("temp_vel", 0.9))},
    }


def read_bar(raw: dict[str, Any], unit: int) -> dict[str, Any]:
    """A bar of NoteEvents as June reads it: straight, as she was trained. The band's notes are; the player's come with the swing they were played with."""
    hits, band = [], {}
    swung = 0.5 + raw["swing"] / 4
    for e in raw["events"]:
        start, vel, part = max(0.0, e["start"]), int(e["vel"]), e["part"]
        if vel <= 0:
            continue
        if part == "player" and raw["swing"] > 0:
            start = float(kit.unswing(np.array([start]), 1 if unit == 8 else 2, swung)[0])
        bar, slot = kit.nearest_slot(start)
        if bar != 0:
            continue
        if part == "drums":
            if e["note"] in JAMSTATE_TO_KIT:
                hits.append((slot, JAMSTATE_TO_KIT[e["note"]], kit.vel_bin(vel)))
        elif part in ROLE_OF:
            on = band.setdefault(ROLE_OF[part], {})
            v, n = on.get(slot, (0, 0))
            on[slot] = (max(v, vel), n + 1)
    return {"drums": kit.playable(hits), "band": {r: [(s, kit.band_vel_bin(v), int(n >= 2)) for s, (v, n) in sorted(on.items())] for r, on in band.items()}}


def style_of(style: str | None, genre: str | None) -> str:
    if style and style.upper() in kit.STYLES:
        return style.upper()
    # "blues-rock" is blues first: the order of GENRE_STYLE.
    return next((v for k, v in GENRE_STYLE.items() if k in (genre or "").lower()), "GENERAL")


def core(hits: list) -> set:
    """The pattern a listener would name: kick and backbeat, ghosts left out."""
    return {(s, d) for s, d, v in hits if d in (D["kick"], *BACKBEAT) and v >= 2}


def is_settled(own: list[list]) -> bool:
    c = [core(h) for h in own]
    return any(len(c) >= n * SETTLED and all(c[-i] == c[-i - n] for i in range(1, n * SETTLED - n + 1)) for n in (1, 2))


def varies(hits: list, own: list[list]) -> bool:
    a, b = core(hits), core(own[-1])
    return all(a != core(h) for h in own[-2:]) and len(a & b) >= 0.6 * len(a | b)


def loud_snares(hits: list) -> int:
    """Places in the bar with a snare above a ghost, or a tom."""
    return len({s for s, d, v in hits if d in kit.TOMS or (d in BACKBEAT and v >= 2)})


def obeys(hits: list, ask: dict[str, Any], style: str, before: list[list]) -> int:
    """How much of what was asked is in the bar. Negative when the feel is wrong: the rule-based June plays that bar better."""
    feel = FEEL[ask["feel"]]
    if feel and kit.time_label(hits) != feel:
        return -1
    score = 0 if feel or style == "JAZZ" else 2 * (kit.time_label(hits) == 0)
    score += 2 * ((kit.fill_beats(hits, before) > 0) == (ask["fill"] > 0))
    score += kit.crash_label(hits) == int(ask["crash"])
    score -= not ask["fill"] and loud_snares(hits) > CROWDED
    return score + (kit.cymbal_label(hits) == int(ask["cymbal"] == "ride"))


class Drummer:
    def __init__(self, ckpt: Path, device: str) -> None:
        self.june, self.tok, self.ck = load_june(ckpt, device)
        if device == "cuda":
            self.june = self.june.to(torch.bfloat16)
        self.lock = threading.Lock()
        self.ckpt = str(ckpt)
        for _ in range(3):
            self.generate({"bars": [], "bpm": 110, "genre": "funk", "versions": [{"level": 2}] * 6})

    def generate(self, req: Any) -> dict[str, Any]:
        t0 = time.perf_counter()
        req = check(req)
        tok = self.tok
        style = style_of(req["style"], req["genre"])
        amount, unit = req["amount"], req["unit"]
        kind = 1 if unit == 8 and amount >= 0.34 else 2 if unit == 16 and amount >= 0.28 else 0
        song = {"style": style, "swing": kind, "bpm": kit.bpm_bin(req["bpm"]), "perf": 1}
        bars = [read_bar(b, unit) for b in req["bars"]]
        own = [b["drums"] for b in bars if b["drums"]]
        bars = bars[-4:]  # what she was trained to hear
        asks = req["versions"]

        # A new section starts a new groove: June hears the band but not her own last bars.
        fresh = req["new_section"]
        settled = not fresh and is_settled(own)
        srcs, plains, ctrls, plain_ctrls = [], [], [], []
        for a in asks:
            c = {**song, "dens": a["level"], "loud": a["level"], "cym": int(a["cymbal"] == "ride"), "fill": a["fill"], "crash": int(a["crash"])}
            if c["fill"]:
                c["dens"] = c["loud"] = AUTO
            # Jazz keeps time on the ride: there is no backbeat to ask for unless the feel is changed on purpose.
            feel = FEEL[a["feel"]]
            c["time"] = AUTO if style == "JAZZ" and feel == 0 else feel
            heard = [{"drums": [] if fresh or (settled and i < len(bars) - 1) else b["drums"], "band": b["band"]} for i, b in enumerate(bars)]
            ctrl = tok.controls(c)
            plain = tok.controls(song | {"style": "GENERAL"})
            ctrls.append(ctrl), plain_ctrls.append(plain)
            srcs.append(tok.context(heard, ctrl)), plains.append(tok.context(heard, plain))

        # Each version is written a few times over, and the one that does most of what was asked is kept.
        rows = [i for i, a in enumerate(asks) for _ in range(SETTLED_TRIES if settled else TRIES[a["feel"]])]
        off = np.where(TRIPLETS & (kind != 0), -np.inf, 0.0)
        if not self.lock.acquire(timeout=MAX_WAIT_S):
            raise Busy("June is busy with other bars")
        try:
            heat = SETTLED_HEAT if settled else 1.0
            made = self.june.play(
                [srcs[i] for i in rows], [ctrls[i] for i in rows], tok, plain=([plains[i] for i in rows], [plain_ctrls[i] for i in rows]), cfg=req["cfg"],
                temp_pos=req["temp_pos"] * heat, temp_hit=req["temp_hit"] * heat, temp_vel=req["temp_vel"],
                bias=lambda r, hits, slot: (off, TOM_NUDGE if asks[rows[r]]["fill"] else -2.0 * max(0, loud_snares(hits) - CROWDED + 1) * SNARES_TOMS, 0.0),
            )
        finally:
            self.lock.release()
        best: list[tuple[float, list] | None] = [None] * len(asks)
        for i, h in zip(rows, made):
            score = obeys(h, asks[i], style, own[-4:]) + (0.5 if settled and varies(h, own) else 0)
            if best[i] is None or score > best[i][0]:
                best[i] = (score, h)
        ms = (time.perf_counter() - t0) * 1000
        return {"versions": [self.events(h, a, style, own[-4:]) if score >= 0 else {"events": [], "fill": None} for (score, h), a in zip(best, asks)], "style": style, "latency_ms": round(ms, 1), "fresh": fresh, "settled": settled}

    def events(self, hits: list, ask: dict[str, Any], style: str, before: list[list]) -> dict[str, Any]:
        """The notes, and the stretch of the bar a fill really takes up: null when June was asked for one and didn't play it."""
        level = ask["level"]
        mix = JAZZ_MIX if style == "JAZZ" else MIX
        gain = {}
        for fam, want in mix.items():
            # Ghost notes stay ghosts: they neither count toward the backbeat's average nor move with it.
            vels = [kit.VEL_DECODE[v] for _, d, v in hits if FAMILY.get(d) == fam and (fam != "backbeat" or v >= 2)]
            gain[fam] = float(np.clip(want[level] / np.mean(vels), 0.6, 1.25)) if vels else 1.0
        out = []
        for s, d, v in hits:
            dur = 0.45 if d == D["openHat"] else 2.0 if d == D["crash"] else 0.1
            fam = FAMILY.get(d, "backbeat")
            g = 1.0 if fam == "backbeat" and v < 2 else gain[fam]
            out.append({"start": round(kit.SLOT_BEATS[s], 4), "dur": dur, "note": KIT_GM[d], "vel": int(np.clip(round(kit.VEL_DECODE[v] * g), 12, 124)), "part": "drums"})
        n = kit.fill_beats(hits, before) if ask["fill"] else 0
        fill = {"from": 4 - n, "to": 4} if n else None
        return {"events": out, "fill": fill}


def handler(drummer: Drummer) -> type[BaseHTTPRequestHandler]:
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a: Any) -> None:
            pass

        def _send(self, status: int, body: Any) -> None:
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self) -> None:
            if self.path != "/health":
                return self._send(404, {"error": "not found"})
            self._send(200, {"ok": True, "checkpoint": drummer.ckpt, "epoch": drummer.ck["epoch"], "params": sum(p.numel() for p in drummer.june.parameters())})

        def do_POST(self) -> None:
            if self.path != "/generate":
                return self._send(404, {"error": "not found"})
            try:
                size = int(self.headers.get("content-length") or 0)
                if not 0 <= size <= MAX_BODY:
                    self.close_connection = True
                    return self._send(413, {"error": f"at most {MAX_BODY} bytes"})
                req = json.loads(self.rfile.read(size))
                got = drummer.generate(req)
            except ValueError as e:
                return self._send(400, {"error": str(e)})
            except Busy as e:
                return self._send(503, {"error": str(e)})
            except Exception:
                log.exception("a bar failed")
                return self._send(500, {"error": "June couldn't write this bar"})
            log.info("%s level %s fresh %s hits %s %.0f ms", got["style"], [v.get("level") for v in req.get("versions", [])], got["fresh"], [len(v["events"]) for v in got["versions"]], got["latency_ms"])
            self._send(200, got)

    return H


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8092)
    ap.add_argument("--checkpoint", type=Path, default=ROOT / "runs/june_v1/best.pt")
    ap.add_argument("--device", default="cuda" if torch.cuda.is_available() else "cpu")
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    d = Drummer(args.checkpoint, args.device)
    log.info("June on http://%s:%d (%s, epoch %d)", args.host, args.port, args.checkpoint, d.ck["epoch"])
    ThreadingHTTPServer((args.host, args.port), handler(d)).serve_forever()


if __name__ == "__main__":
    main()
