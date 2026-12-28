"""June's musical vocabulary: jamstate's 13-piece kit, a clean straight grid, and self-supervised bar labels.

Everything June reads and writes is on a STRAIGHT grid. `Engine.feelBar` adds swing and humanize after a
bar is generated, so swung training songs are un-swung first (the inverse of `swingTime` in web/src/core/feel.ts)
and only the fact that they swing is kept, as a <SWING> control.
"""

from __future__ import annotations

from typing import Sequence

import numpy as np

# jamstate's kit (web/src/core/groove.ts DRUM), in the order hits at one position are written.
KIT = ["kick", "pedalHat", "stick", "snare", "clap", "tomLo", "tomMid", "tomHi", "hat", "openHat", "ride", "bell", "crash"]
KIT_GM = [36, 44, 37, 38, 39, 45, 47, 50, 42, 46, 51, 53, 49]
D = {name: i for i, name in enumerate(KIT)}
N_DRUMS = len(KIT)
FEET = {D["kick"], D["pedalHat"]}
TOMS = (D["tomLo"], D["tomMid"], D["tomHi"])
HAT_FAMILY = (D["hat"], D["openHat"])
RIDE_FAMILY = (D["ride"], D["bell"])
BACKBEAT = (D["snare"], D["stick"], D["clap"])

# General MIDI plus the Roland TD-11 articulations in the Groove MIDI Dataset (22/26 hat edge, 58 tom rim).
_GM = {
    "kick": (35, 36), "stick": (37,), "snare": (38, 40), "clap": (39,), "hat": (42, 22), "pedalHat": (44,),
    "openHat": (46, 26), "tomLo": (41, 43, 58), "tomMid": (45, 47), "tomHi": (48, 50),
    "crash": (49, 52, 55, 57), "ride": (51, 59), "bell": (53,),
}
GM_TO_KIT = {p: D[k] for k, ps in _GM.items() for p in ps}
# Reading jamstate's own drums back: its low tom is 45, which General MIDI files use for a middle one.
JAMSTATE_TO_KIT = {**GM_TO_KIT, **{p: i for i, p in enumerate(KIT_GM)}}

# 24 positions per 4/4 bar: sixteenths and eighth-note triplets.
TICKS_PER_BEAT = 12
BEAT_TICKS = (0, 3, 4, 6, 8, 9)
SLOTS_PER_BEAT = len(BEAT_TICKS)
N_SLOTS = 4 * SLOTS_PER_BEAT
SLOT_TICKS = [12 * b + t for b in range(4) for t in BEAT_TICKS]
SLOT_BEATS = [t / 12 for t in SLOT_TICKS]
TICK_TO_SLOT = {t: i for i, t in enumerate(SLOT_TICKS)}
_TICKS_EXT = np.array(BEAT_TICKS + (12,), dtype=np.float64) / 12
_GRID16 = np.array([0, 3, 6, 9, 12]) / 12
_GRID8T = np.array([0, 4, 8, 12]) / 12

# Six velocity bins: ghost, soft, light, medium, strong, accent.
VEL_EDGES = (34, 54, 74, 92, 109)
VEL_DECODE = (26, 45, 65, 84, 101, 116)
N_VELS = 6
# Four for the band's onsets.
BAND_VEL_EDGES = (45, 75, 105)

STYLES = ["GENERAL", "ROCK", "JAZZ", "FUNK", "METAL", "BLUES", "JAM", "POP", "LATIN"]
SWINGS = ["STRAIGHT", "SWING8", "SWING16"]
BPM_EDGES = (72, 88, 100, 112, 124, 140, 165)
BAND_ROLES = ["BASS", "GUITAR", "KEYS", "LEAD"]

AUTO = -1  # a label that is unknown, or a control left to June


def vel_bin(v: float) -> int:
    return int(np.searchsorted(VEL_EDGES, v, side="right"))


def band_vel_bin(v: float) -> int:
    return int(np.searchsorted(BAND_VEL_EDGES, v, side="right"))


def bpm_bin(bpm: float) -> int:
    return int(np.searchsorted(BPM_EDGES, bpm, side="right"))


def nearest_slot(beat: float) -> tuple[int, int]:
    """(bar, slot) nearest to an absolute beat."""
    b = int(np.floor(beat))
    k = int(np.argmin(np.abs(_TICKS_EXT - (beat - b))))
    if k == SLOTS_PER_BEAT:
        b, k = b + 1, 0
    return b // 4, (b % 4) * SLOTS_PER_BEAT + k


def quantize_drums(beats: np.ndarray, swung: bool) -> np.ndarray:
    """Snap onsets (absolute beats) to ticks, choosing sixteenths or triplets once per beat so a human beat never mixes both.

    In an (un-swung) shuffle a lone late off-beat is the swung eighth played a little harder, never a sixteenth.
    """
    base = np.floor(beats + 1 / 24).astype(np.int64)
    frac = beats - base
    allow_triplets = not swung
    if swung:
        late = (frac > 0.55) & (frac < 0.86)
        has_and = set(base[(frac > 0.36) & (frac <= 0.55)].tolist())
        frac = np.where(late & ~np.isin(base, list(has_and) or [-(10**9)]), 0.5, frac)
    out = np.empty(len(beats), dtype=np.int64)
    e16 = np.abs(frac[:, None] - _GRID16[None]).min(1)
    e8t = np.abs(frac[:, None] - _GRID8T[None]).min(1)
    for b in np.unique(base):
        m = base == b
        trip = allow_triplets and e8t[m].sum() + 0.03 * m.sum() < e16[m].sum()
        grid = _GRID8T if trip else _GRID16
        out[m] = b * 12 + np.rint(grid[np.abs(frac[m][:, None] - grid[None]).argmin(1)] * 12).astype(np.int64)
    return out


def detect_swing(beats: np.ndarray) -> tuple[int, float]:
    """(swing kind, off-beat position 0.5..0.75) read off a drummer's onsets."""
    f = beats % 1.0
    off = f[(f > 0.44) & (f < 0.72)]
    if len(off) >= 12:
        p = float(np.median(off))
        if p > 0.585 and (np.abs(f - 0.25) < 0.035).mean() < 0.06:
            return 1, min(p, 0.72)
    g = beats % 0.5
    off16 = g[(g > 0.19) & (g < 0.40)]
    if len(off16) >= 24:
        p = float(np.median(off16)) * 2
        # A twelve-eight or triplet feel puts as much at 1/6 as at 1/3 of the half beat; swung sixteenths don't.
        if p > 0.57 and (np.abs(g - 1 / 6) < 0.03).sum() < 0.4 * len(off16):
            return 2, min(p, 0.72)
    return 0, 0.5


def unswing(beats: np.ndarray, kind: int, p: float) -> np.ndarray:
    if kind == 0:
        return beats
    pair = 1.0 if kind == 1 else 0.5
    k = np.floor(beats / pair + 1e-9)
    ph = beats / pair - k
    straight = np.where(ph <= p, ph * (0.5 / p), 0.5 + (ph - p) * (0.5 / (1 - p)))
    return (k + straight) * pair


Hit = tuple[int, int, int]  # slot, drum, velocity bin


def playable(hits: Sequence[Hit]) -> list[Hit]:
    """At most two hands and one foot per cymbal or drum at a time: what one drummer can play."""
    by_slot: dict[int, dict[int, int]] = {}
    for s, d, v in hits:
        cur = by_slot.setdefault(s, {})
        cur[d] = max(v, cur.get(d, 0))
    out: list[Hit] = []
    # Who goes first when there are more hands than two: the accents, the backbeat, toms, then timekeeping.
    prio = {D["crash"]: 0, D["snare"]: 1, D["stick"]: 2, D["clap"]: 5, **{t: 2 for t in TOMS}, D["openHat"]: 3, D["bell"]: 3, D["hat"]: 4, D["ride"]: 4}
    for s in sorted(by_slot):
        cur = by_slot[s]
        if D["hat"] in cur and D["openHat"] in cur:
            del cur[D["hat"]]
        if D["ride"] in cur and D["bell"] in cur:
            del cur[D["ride"]]
        hands = sorted((d for d in cur if d not in FEET), key=lambda d: prio[d])
        keep = set(hands[:2]) | (cur.keys() & FEET)
        out.extend((s, d, cur[d]) for d in sorted(keep))
    return out


# ---------- self-supervised bar labels ----------

def time_label(hits: Sequence[Hit]) -> int:
    """0 backbeat on two and four, 1 half time (on three), 2 double time (on the off-beats), AUTO for none of them."""
    beats = {SLOT_TICKS[s] for s, d, v in hits if d in BACKBEAT and v >= 2}
    two_four = (12 in beats) + (36 in beats)
    offs = sum(t in beats for t in (6, 18, 30, 42))
    if offs >= 3 and two_four == 0:
        return 2
    if two_four == 2:
        return 0
    if 24 in beats and two_four == 0 and offs <= 1:
        return 1
    return AUTO


def cymbal_label(hits: Sequence[Hit]) -> int:
    """0 hat, 1 ride, AUTO when neither keeps the time."""
    hat = sum(d in HAT_FAMILY for _, d, _ in hits)
    ride = sum(d in RIDE_FAMILY for _, d, _ in hits)
    if hat >= 3 and hat > 2 * ride:
        return 0
    if ride >= 3 and ride > 2 * hat:
        return 1
    return AUTO


def crash_label(hits: Sequence[Hit]) -> int:
    return int(any(s == 0 and d == D["crash"] for s, d, _ in hits))


def fill_weight(hits: Sequence[Hit]) -> np.ndarray:
    """How much snare and tom activity each beat holds."""
    w = np.zeros(4)
    for s, d, _ in hits:
        if d in TOMS:
            w[s // SLOTS_PER_BEAT] += 1.5
        elif d in (D["snare"], D["clap"]):
            w[s // SLOTS_PER_BEAT] += 1.0
    return w


def fill_beats(hits: Sequence[Hit], neighbours: Sequence[Sequence[Hit]], crash_next: bool = False) -> int:
    """How many beats at the end of the bar are a fill: snare and toms well above what the bars around it play."""
    w = fill_weight(hits)
    base = np.median([fill_weight(n) for n in neighbours], axis=0) if len(neighbours) else np.zeros(4)
    need = 1.0 if crash_next else 1.5
    busy = (w - base >= need) & (w >= 2)
    if not busy[3]:
        return 0
    n = 1
    while n < 4 and busy[3 - n]:
        n += 1
    return n


def fill_label(hits: Sequence[Hit], neighbours: Sequence[Sequence[Hit]], crash_next: bool) -> int:
    """0 no fill, 1 a fill on the last beat, 2 a longer one."""
    return min(2, fill_beats(hits, neighbours, crash_next))


def loudness(hits: Sequence[Hit]) -> float:
    """Mean decoded velocity of the hits that carry the bar (ghosts left out)."""
    v = [VEL_DECODE[x[2]] for x in hits if x[2] >= 1]
    return float(np.mean(v)) if v else 0.0
