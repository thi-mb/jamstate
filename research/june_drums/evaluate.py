"""Does June do what she's asked, hold a groove like the parts she learned from, and hear the band? On held-out songs.

  controls  each control asked for on the same bars, straight from the model
  rollout   bars from her own history over a real band. By default she is told the original part's density, loudness, feel, cymbal,
            fill and crash for each bar, so agreement there shows control, not judgement; --free tells her nothing
  listen    her kicks against the bass, with this song's bass or another's and the rest of the band left alone
  served    the controls again through drums_server.py: several tries, new grooves, fill settings and all
  jam       lock-ups in jams written by `npm run neural-jam` (--jams a.json b.json)

Usage: .venv/bin/python research/june_drums/evaluate.py --part rollout --free --bars 64
"""

from __future__ import annotations

import argparse
import json
import random
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import kit  # noqa: E402
from data import bar_labels, load  # noqa: E402
from kit import AUTO, BACKBEAT, D, HAT_FAMILY, RIDE_FAMILY, SLOT_TICKS, bpm_bin  # noqa: E402
from model import load_june  # noqa: E402


def bare(b: dict) -> dict:
    return {"drums": b["drums"], "band": b["band"]}


def base_controls(song: dict) -> dict:
    return {"style": song["style"], "swing": song["swing"], "bpm": bpm_bin(song["bpm"]), "perf": 1}


def play(june, tok, asks: list[tuple[list[dict], dict]], cfg: float = 1.5, batch: int = 96, seed: int = 0, **kw) -> list:
    out = []
    for i in range(0, len(asks), batch):
        part = asks[i : i + batch]
        ctrl = [tok.controls(c) for _, c in part]
        src = [tok.context(b, c) for (b, _), c in zip(part, ctrl)]
        plain = [tok.controls({"bpm": c["bpm"], "swing": c["swing"], "perf": c.get("perf", AUTO)}) for _, c in part]
        out += june.play(src, ctrl, tok, plain=([tok.context(b, c) for (b, _), c in zip(part, plain)], plain), cfg=cfg, seed=i + seed, **kw)
    return out


def windows(songs: list[dict], n: int, seed: int = 0, need_band: bool = True) -> list[tuple[dict, int]]:
    rnd = random.Random(seed)
    got = []
    while len(got) < n:
        s = rnd.choice(songs)
        if len(s["bars"]) < 12:
            continue
        t = rnd.randrange(5, len(s["bars"]))
        w = s["bars"][t - 4 : t + 1]
        if all(b["n"] >= 5 for b in w) and w[-1]["fill"] == 0 and (not need_band or all(len(b["band"]) >= 2 for b in w)):
            got.append((s, t))
    return got


def controls_report(june, tok, edges, songs, n: int, cfg: float) -> dict:
    """Ask for each value of each control on the same bars. What comes back is measured the way the training labels were."""
    wins = windows(songs, n, 1)
    rep: dict = {}
    for ctl, values in (("fill", (0, 1, 2)), ("crash", (0, 1)), ("cym", (0, 1)), ("time", (0, 1, 2)), ("dens", (0, 1, 2, 3)), ("loud", (0, 1, 2, 3))):
        rows = {}
        for v in values:
            asks = [([bare(b) for b in s["bars"][t - 4 : t]], {**base_controls(s), "fill": 0, "crash": 0, ctl: v}) for s, t in wins]
            bars = play(june, tok, asks, cfg)
            if ctl == "dens":
                rows[v] = round(float(np.mean([len(b) for b in bars])), 1)
            elif ctl == "loud":
                rows[v] = round(float(np.mean([kit.loudness(b) for b in bars])), 1)
            else:
                ok = exact = 0
                for (s, t), b in zip(wins, bars):
                    near = [x["drums"] for x in s["bars"][max(0, t - 4) : t + 5] if x["n"] >= 4]
                    got = {"fill": lambda: kit.fill_label(b, near, False), "crash": lambda: kit.crash_label(b), "cym": lambda: kit.cymbal_label(b), "time": lambda: kit.time_label(b)}[ctl]()
                    ok += (got > 0) == (v > 0) if ctl == "fill" else got == v
                    exact += got == v
                rows[v] = round(100 * ok / len(bars), 1)
                if ctl == "fill" and v:
                    rows[f"{v}, right length"] = round(100 * exact / len(bars), 1)
        rep[ctl] = rows
    return rep


def groove(bars: list[list]) -> dict:
    """What a listener notices about a run of drum bars."""
    core = [frozenset((s, d) for s, d, v in b if d in (D["kick"], *BACKBEAT) and v >= 2) for b in bars]
    streak = best = 1
    for a, b in zip(core, core[1:]):
        streak = streak + 1 if a == b else 1
        best = max(best, streak)
    jac = [len(a & b) / max(1, len(a | b)) for a, b in zip(core, core[1:])]
    cym = [[kit.VEL_DECODE[v] for _, d, v in b if d in HAT_FAMILY + RIDE_FAMILY] for b in bars]
    loop = 1  # the longest stretch where every bar is one of the two before it: a one- or two-bar pattern going round
    run = 1
    for i in range(1, len(core)):
        run = run + 1 if core[i] in core[max(0, i - 2) : i] else 1
        loop = max(loop, run)
    return {
        "hits": np.mean([len(b) for b in bars]),
        "repeat_exact": np.mean([a == b for a, b in zip(bars, bars[1:])]),
        "core_same": np.mean([a == b for a, b in zip(core, core[1:])]),
        "core_jaccard": np.mean(jac),
        "core_streak": best,
        "core_loop": loop,
        "backbeat": np.mean([kit.time_label(b) == 0 for b in bars]),
        "cym_vel_std": np.mean([np.std(c) for c in cym if len(c) >= 4] or [0]),
        "ghosts": np.mean([sum(d == D["snare"] and v <= 1 for _, d, v in b) for b in bars]),
        "kicks": np.mean([sum(d == D["kick"] for _, d, _ in b) for b in bars]),
        "fills": np.mean([kit.fill_label(b, [x for x in bars if x is not b][:8], False) > 0 for b in bars]),
        "loud": np.mean([kit.loudness(b) for b in bars]),
    }


def rollout(june, tok, edges, songs, n_songs: int, n_bars: int, cfg: float, controlled: bool, **kw) -> tuple[list, list]:
    """June plays n bars from her own history over the real band. Controlled: she is told the level and the arrangement, as in jamstate."""
    rnd = random.Random(5)
    pool = [s for s in songs if len(s["bars"]) >= n_bars + 12]
    n_songs = min(n_songs, 4 * len(pool))
    picks = []
    while len(picks) < n_songs:
        s = rnd.choice(pool)
        t = rnd.randrange(4, len(s["bars"]) - n_bars)
        if all(b["n"] >= 5 for b in s["bars"][t - 4 : t + n_bars]):
            picks.append((s, t))
    mine = [[bare(b) for b in s["bars"][t - 4 : t]] for s, t in picks]
    for k in range(n_bars):
        asks = []
        for (s, t), hist in zip(picks, mine):
            c = base_controls(s)
            if controlled:
                lab = bar_labels(s, s["bars"][t + k], edges)
                c |= {x: lab[x] for x in ("dens", "loud", "time", "cym", "fill", "crash")}
            asks.append((hist[-4:], c))
        for (s, t), hist, bar in zip(picks, mine, play(june, tok, asks, cfg, seed=1000 * k, **kw)):
            hist.append({"drums": bar, "band": s["bars"][t + k]["band"]})
    return [[b["drums"] for b in s["bars"][t : t + n_bars]] for s, t in picks], [[b["drums"] for b in h[4:]] for h in mine]


def listen_report(june, tok, songs, n: int, cfg: float) -> dict:
    """With no history of her own: how often a kick off the one lands with the bass, given this song's bass or the bass of another
    song in the same style and swing. The rest of the band stays, so only the bass can make the difference."""
    wins = [(s, t) for s, t in windows(songs, 8 * n, 3) if all(len(b["band"].get("BASS", [])) >= 3 for b in s["bars"][t - 4 : t + 1])]
    rnd = random.Random(4)
    pairs = []
    for s, t in wins:
        same = [w for w in wins if w[0] is not s and w[0]["style"] == s["style"] and w[0]["swing"] == s["swing"]]
        if same and len(pairs) < n:
            pairs.append((s, t, rnd.choice(same)))

    def land(bass_of, hits) -> tuple[int, int]:
        b = {SLOT_TICKS[x[0]] for x in bass_of} - {0, 24}
        k = {SLOT_TICKS[s] for s, d, _ in hits if d == D["kick"]} - {0, 24}
        return len(b & k), len(k)

    ctl = lambda s: {**base_controls(s), "fill": 0, "crash": 0}  # noqa: E731
    asks = [([{"drums": [], "band": b["band"]} for b in s["bars"][t - 4 : t]], ctl(s)) for s, t, _ in pairs]
    swaps = [
        ([{"drums": [], "band": {**b["band"], "BASS": x["band"]["BASS"]}} for b, x in zip(s["bars"][t - 4 : t], o["bars"][u - 4 : u])], ctl(s))
        for s, t, (o, u) in pairs
    ]
    bass = [s["bars"][t]["band"]["BASS"] for s, t, _ in pairs]
    rows = {
        "original part": [land(b, s["bars"][t]["drums"]) for b, (s, t, _) in zip(bass, pairs)],
        "June, this bass": [land(b, h) for b, h in zip(bass, play(june, tok, asks, cfg))],
        "June, another song's bass": [land(b, h) for b, h in zip(bass, play(june, tok, swaps, cfg))],
    }
    arr = {k: np.array(v, dtype=float) for k, v in rows.items()}
    pooled = lambda x: 100 * x[:, 0].sum() / max(1, x[:, 1].sum())  # noqa: E731
    r = np.random.default_rng(0)
    boot = []
    for _ in range(2000):
        i = r.integers(0, len(pairs), len(pairs))
        boot.append(pooled(arr["June, this bass"][i]) - pooled(arr["June, another song's bass"][i]))
    lo, hi = np.percentile(boot, [2.5, 97.5])
    dens = np.array([sum(len(v) for b in s["bars"][t - 4 : t] for v in b["band"].values()) for s, t, _ in pairs])
    mine = np.array([len(b) for b in play(june, tok, asks, cfg)])
    q = dens <= np.percentile(dens, 33), dens >= np.percentile(dens, 67)
    return {
        "bars": len(pairs),
        "kicks off the one and three landing with the bass %": {k: {"%": round(pooled(v), 1), "kicks": int(v[:, 1].sum())} for k, v in arr.items()},
        "what the right bass adds, points": {"mean": round(pooled(arr["June, this bass"]) - pooled(arr["June, another song's bass"]), 1), "95% interval": [round(lo, 1), round(hi, 1)]},
        "hits per bar, no level given": {"sparse band": round(float(mine[q[0]].mean()), 1), "busy band": round(float(mine[q[1]].mean()), 1)},
    }


def streaks(rows: list[list[list]]) -> dict:
    """The longest run of one kick and backbeat pattern in each song."""
    g = [groove(r) for r in rows]
    best, loop = np.array([x["core_streak"] for x in g]), np.array([x["core_loop"] for x in g])
    n = np.array([len(r) for r in rows])
    return {"two-bar loops count": {"median": float(np.median(loop)), "90th percentile": round(float(np.percentile(loop, 90)), 1), "longest": int(loop.max())}, "songs": len(rows), "bars": int(n.max()), "mean": round(float(best.mean()), 1), "median": float(np.median(best)), "90th percentile": round(float(np.percentile(best, 90)), 1), "longest": int(best.max()), "whole song on one pattern %": round(100 * float((best == n).mean()), 1)}


def served_report(ckpt: Path, songs, n: int) -> dict:
    """What comes out of the server for the versions the page asks for. `on`: carrying on in the original part's groove; `new`: a new groove."""
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
    from drums_server import KIT_GM, Drummer

    part = {"BASS": "bass", "GUITAR": "guitar", "KEYS": "chords", "LEAD": "player"}
    vel = (35, 60, 90, 115)
    back = {g: i for i, g in enumerate(KIT_GM)}

    def events(b: dict) -> list[dict]:
        out = [{"start": kit.SLOT_BEATS[s], "note": KIT_GM[d], "vel": kit.VEL_DECODE[v], "part": "drums"} for s, d, v in b["drums"]]
        for role, on in b["band"].items():
            out += [{"start": kit.SLOT_BEATS[s], "note": 60 + 4 * k, "vel": vel[v], "part": part[role]} for s, v, chord in on for k in range(2 if chord else 1)]
        return out

    d = Drummer(ckpt, "cuda")
    base = {"feel": "normal", "cymbal": "hat", "fill": 0, "crash": False}
    asks = {
        "fill, last beat": {"fill": 1}, "fill, longer": {"fill": 2}, "crash": {"crash": True}, "no fill": {}, "ride": {"cymbal": "ride"}, "half time": {"feel": "half_time"}, "double time": {"feel": "double_time"},
    }
    ok: dict[str, dict[str, list]] = {k: {"on": [], "new": []} for k in asks}
    length, hits, ms = [], {lv: [] for lv in range(4)}, []
    for i, (s, t) in enumerate(windows(songs, n, 6)):
        bars = [{"events": events(b), "swing": 0} for b in s["bars"][t - 4 : t]]
        before = [b["drums"] for b in s["bars"][t - 4 : t]]
        song = {"bars": bars, "bpm": float(np.clip(s["bpm"], 40, 300)), "style": s["style"], "swing": {"amount": (0, 0.6, 0.4)[s["swing"]], "unit": (8, 8, 16)[s["swing"]]}}
        for how in ("on", "new"):
            made = d.generate({**song, "new_section": how == "new", "versions": [{**base, "level": 1 + i % 3, **a} for a in asks.values()]})
            ms.append(made["latency_ms"])
            for (name, a), v in zip(asks.items(), made["versions"]):
                h = sorted({(kit.nearest_slot(e["start"])[1], back[e["note"]], kit.vel_bin(e["vel"])) for e in v["events"]})
                beats = kit.fill_beats(h, before) if h else 0
                ok[name][how].append({"fill, last beat": beats > 0, "fill, longer": beats > 0, "crash": kit.crash_label(h) == 1, "no fill": bool(h) and beats == 0, "ride": kit.cymbal_label(h) == 1, "half time": bool(h), "double time": bool(h)}[name])
                if a.get("fill"):
                    length.append(min(beats, 2) == a["fill"])
        for lv, v in enumerate(d.generate({**song, "versions": [{**base, "level": lv} for lv in range(4)]})["versions"]):
            hits[lv].append(len(v["events"]))
    return {
        "bars": n, "done as asked %": {k: {h: round(100 * float(np.mean(x)), 1) for h, x in v.items()} for k, v in ok.items()}, "fill of the length asked for %": round(100 * float(np.mean(length)), 1),
        "hits per bar by level": [round(float(np.mean(hits[lv])), 1) for lv in range(4)], "latency ms": {"median": round(float(np.median(ms))), "95th percentile": round(float(np.percentile(ms, 95)))},
    }


def jam_report(paths: list[Path]) -> dict:
    """Runs of one kick and backbeat pattern in jams through the real engine, counted over bars where the drums play."""
    rep = {}
    for p in paths:
        runs, run = [], []
        for b in json.loads(p.read_text())["bars"]:
            hits = sorted({(kit.nearest_slot(e["start"])[1], kit.JAMSTATE_TO_KIT[e["note"]], kit.vel_bin(e["vel"])) for e in b["grid"] or [] if e["start"] < 3.95 and e["note"] in kit.JAMSTATE_TO_KIT})
            if hits:
                run.append(hits)
            elif run:
                runs, run = [*runs, run], []
        runs = [r for r in [*runs, run] if r]
        g = [groove(r) for r in runs]
        rep[p.stem] = {"bars": sum(map(len, runs)), "longest run of one pattern": max(x["core_streak"] for x in g), "or going round two bars": max(x["core_loop"] for x in g), "same as the bar before %": round(100 * sum(x["core_same"] * (len(r) - 1) for x, r in zip(g, runs) if len(r) > 1) / max(1, sum(len(r) - 1 for r in runs)), 1), "patterns used": len({frozenset((s, d) for s, d, v in b if d in (D["kick"], *BACKBEAT) and v >= 2) for r in runs for b in r})}
    return rep


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", type=Path, default=Path("research/runs/june_v1/best.pt"))
    ap.add_argument("--data", type=Path, default=Path("research/data/june_processed/test.pkl"))
    ap.add_argument("--part", choices=["controls", "rollout", "listen", "served", "jam"], required=True)
    ap.add_argument("--n", type=int, default=192)
    ap.add_argument("--cfg", type=float, default=1.5)
    ap.add_argument("--temps", type=float, nargs=3, default=(0.8, 0.8, 0.9))
    ap.add_argument("--free", action="store_true", help="rollout with every control left to June")
    ap.add_argument("--bars", type=int, default=16, help="rollout length")
    ap.add_argument("--jams", type=Path, nargs="*", default=[])
    args = ap.parse_args()
    if args.part == "jam":
        return print(json.dumps({"jam": jam_report(args.jams)}, indent=1))
    june, tok, ck = load_june(args.ckpt, "cuda")
    songs = load(args.data)
    if args.part == "served":
        rep = served_report(args.ckpt, [s for s in songs if s["src"] != "gmd"], args.n)
    elif args.part == "controls":
        rep = controls_report(june, tok, ck["edges"], [s for s in songs if s["src"] != "gmd"], args.n, args.cfg)
    elif args.part == "listen":
        rep = listen_report(june, tok, [s for s in songs if s["src"] != "gmd"], args.n, args.cfg)
    else:
        tp, th, tv = args.temps
        human = [s for s in songs if s["src"] != "gmd" and s["perf"] == 1]
        real, mine = rollout(june, tok, ck["edges"], human, args.n, args.bars, args.cfg, not args.free, temp_pos=tp, temp_hit=th, temp_vel=tv)
        agg = lambda rows: {k: round(float(np.mean([groove(r)[k] for r in rows])), 2) for k in groove(rows[0])}  # noqa: E731
        rep = {"told the original part's labels": not args.free, "original": agg(real), "june": agg(mine), "longest run of one pattern": {"original": streaks(real), "june": streaks(mine)}}
    print(json.dumps({args.part: rep, "epoch": ck["epoch"]}, indent=1))


if __name__ == "__main__":
    main()
