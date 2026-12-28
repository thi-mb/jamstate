"""Training samples: up to four bars of the whole band -> June's next bar, with her controls read off the bar itself."""

from __future__ import annotations

import pickle
import random
from collections import Counter, defaultdict
from pathlib import Path

import numpy as np
import torch
from torch.utils.data import Dataset, Sampler

from kit import AUTO, BAND_ROLES, STYLES, bpm_bin
from tokens import CONTROL_SIZES, JuneTokens

# What share of the samples each source gets. GMD is 3% of the bars but the only real drummers.
SOURCE_SHARE = {"gmd": 0.24, "slakh": 0.18, "lakh": 0.40, "lakh_general": 0.18}


def load(path: Path) -> list[dict]:
    with open(path, "rb") as f:
        return pickle.load(f)


def quartiles(songs: list[dict]) -> dict:
    """Density quarters within each style (a quiet metal bar is still busy) and loudness quarters over every song whose velocities move."""
    n = defaultdict(list)
    loud = []
    for s in songs:
        for b in s["bars"]:
            if b["n"] >= 3:
                n[s["style"]].append(b["n"])
                if not s["flat"]:
                    loud.append(b["loud"])
    return {"dens": {k: [float(x) for x in np.percentile(v, [25, 50, 75])] for k, v in n.items()}, "loud": [float(x) for x in np.percentile(loud, [25, 50, 75])]}


def bar_labels(song: dict, bar: dict, edges: dict) -> dict:
    d = edges["dens"].get(song["style"], edges["dens"]["GENERAL"])
    return {
        "dens": int(np.searchsorted(d, bar["n"], side="left")),
        "loud": AUTO if song["flat"] else int(np.searchsorted(edges["loud"], bar["loud"])),
        "time": bar["time"], "cym": bar["cym"], "fill": bar["fill"], "crash": bar["crash"],
    }


def thin(hits: list, keep: float = 0.5) -> list:
    slots = {s for s, _, _ in hits if random.random() < keep}
    return [h for h in hits if h[0] in slots]


class JuneBars(Dataset):
    """mode "train" augments; "ctrl" gives every control, "auto" none, "cold" every control but no drum history."""

    def __init__(self, songs: list[dict], tok: JuneTokens, edges: dict, mode: str = "train", limit: int | None = None) -> None:
        self.songs, self.tok, self.edges, self.mode = songs, tok, edges, mode
        idx, w, group = [], [], []
        for i, s in enumerate(songs):
            g = s["src"] if s["src"] != "lakh" else "lakh_general" if s["style"] == "GENERAL" else f"lakh:{s['style']}"
            for t, b in enumerate(s["bars"]):
                if not b["drums"] or (t == 0 and s["src"] != "gmd"):
                    continue
                # A bar that repeats the last one hit for hit only teaches copying: that is how Dom learned to lock for sixty bars.
                x = 0.3 if t and b["drums"] == s["bars"][t - 1]["drums"] else 1.0
                x *= 2.0 if b["fill"] else 1.0
                x *= 1.4 if b["crash"] else 1.0
                x *= 1.5 if t and s["bars"][t - 1]["fill"] else 1.0
                idx.append((i, t))
                w.append(x)
                group.append(g)
        if limit and len(idx) > limit:
            pick = random.Random(7).sample(range(len(idx)), limit)
            idx, w, group = [idx[k] for k in pick], [w[k] for k in pick], [group[k] for k in pick]
        self.idx = idx
        tot: Counter = Counter()
        for g, x in zip(group, w):
            tot[g] += x
        styled = [g for g in tot if g.startswith("lakh:")]
        root = sum(tot[g] ** 0.5 for g in styled)
        share = {g: SOURCE_SHARE["lakh"] * tot[g] ** 0.5 / root if g in styled else SOURCE_SHARE[g] for g in tot}
        self.weights = torch.tensor([x * share[g] / tot[g] for g, x in zip(group, w)], dtype=torch.double)
        self.group_bars = Counter(group)
        size = [[2 + 1.6 * len(b["drums"]) + sum(2 + 2 * min(16, len(v)) for v in b["band"].values()) for b in s["bars"]] for s in songs]
        self.lengths = np.array([sum(size[i][max(0, t - 4) : t]) for i, t in self.idx])

    def __len__(self) -> int:
        return len(self.idx)

    def __getitem__(self, k: int) -> tuple[list[int], list[int], list[int], bool]:
        i, t = self.idx[k]
        song = self.songs[i]
        bars = [{"drums": b["drums"], "band": b["band"]} for b in song["bars"][max(0, t - 4) : t]]
        bar = song["bars"][t]
        c = {"style": song["style"], "swing": song["swing"], "bpm": bpm_bin(song["bpm"]), "perf": song["perf"], **bar_labels(song, bar, self.edges)}
        if self.mode == "train":
            bars, c = self.augment(bars, c)
        elif self.mode == "auto":
            c = {k: v for k, v in c.items() if k in ("style", "swing", "bpm", "perf")}
        elif self.mode == "cold":
            bars = [{"drums": [], "band": b["band"]} for b in bars]
        ctrl = self.tok.controls(c)
        return self.tok.context(bars, ctrl), ctrl, [*self.tok.drums(bar["drums"]), self.tok.eos], bool(song["flat"])

    def augment(self, bars: list[dict], c: dict) -> tuple[list[dict], dict]:
        r = random.random
        # What June remembers of her own playing: often nothing, so the band and the bandleader decide, not her habits.
        h = r()
        for j, b in enumerate(bars):
            last = j == len(bars) - 1
            if h < 0.22 or (h < 0.30 and last) or (h < 0.40 and not last):
                b["drums"] = []
            elif h < 0.50:
                b["drums"] = thin(b["drums"])
        # Who she can hear: Stage mutes, a duo, or nobody at all.
        if r() < 0.17:
            gone = set(BAND_ROLES)
        else:
            gone = {x for x in BAND_ROLES if r() < 0.18}
        swap = dict(zip(BAND_ROLES[1:], random.sample(BAND_ROLES[1:], 3))) if r() < 0.12 else {}
        for b in bars:
            b["band"] = {swap.get(x, x): v for x, v in b["band"].items() if x not in gone}
        if r() < 0.05:
            bars = []
        # The controls she is given: each may be left to her, sometimes all.
        c = dict(c)
        if r() < 0.12:
            for x in CONTROL_SIZES:
                c[x] = AUTO
        else:
            for x in CONTROL_SIZES:
                if r() < 0.28:
                    c[x] = AUTO
        if r() < 0.2:
            c["style"] = "GENERAL"
        if r() < 0.2:
            c["perf"] = AUTO
        return bars, c


class LengthBatches(Sampler):
    """Weighted draws, batched with others of about the same length so little of a batch is padding."""

    def __init__(self, data: JuneBars, batch: int, samples: int, pool: int = 24) -> None:
        self.data, self.batch, self.n, self.pool = data, batch, samples // batch, pool

    def __len__(self) -> int:
        return self.n

    def __iter__(self):
        draw = torch.multinomial(self.data.weights, self.n * self.batch, replacement=True).numpy()
        batches = []
        for at in range(0, len(draw), self.batch * self.pool):
            c = draw[at : at + self.batch * self.pool]
            c = c[np.argsort(self.data.lengths[c])]
            batches += [c[i : i + self.batch].tolist() for i in range(0, len(c), self.batch)]
        random.shuffle(batches)
        return iter(batches)


def collate(batch: list, pad: int = 0) -> dict[str, torch.Tensor]:
    n = len(batch)
    up = lambda x: (x + 15) // 16 * 16  # noqa: E731
    S = up(max(len(b[0]) for b in batch))
    T = up(max(len(b[1]) + len(b[2]) - 1 for b in batch))
    src = np.full((n, S), pad, dtype=np.int64)
    dec = np.full((n, T), pad, dtype=np.int64)
    lab = np.full((n, T), -100, dtype=np.int64)
    for i, (s, c, y, _) in enumerate(batch):
        src[i, : len(s)] = s
        d = c + y[:-1]
        dec[i, : len(d)] = d
        lab[i, len(c) - 1 : len(c) - 1 + len(y)] = y
    return {"src": torch.from_numpy(src), "dec": torch.from_numpy(dec), "labels": torch.from_numpy(lab), "flat": torch.tensor([b[3] for b in batch])}


__all__ = ["JuneBars", "LengthBatches", "STYLES", "bar_labels", "collate", "load", "quartiles"]
