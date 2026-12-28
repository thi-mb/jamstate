"""Train June. Usage: .venv/bin/python research/june_drums/train.py --out research/runs/june_v1"""

from __future__ import annotations

import argparse
import copy
import json
import math
import random
import sys
import time
from pathlib import Path

import numpy as np
import torch
from torch.utils.data import DataLoader

sys.path.insert(0, str(Path(__file__).resolve().parent))
from data import JuneBars, LengthBatches, collate, load, quartiles  # noqa: E402
from model import June, june_loss  # noqa: E402
from tokens import JuneTokens  # noqa: E402


@torch.no_grad()
def score(model: June, loader: DataLoader, tok: JuneTokens) -> float:
    model.eval()
    tot = n = 0.0
    for b in loader:
        b = {k: v.cuda(non_blocking=True) for k, v in b.items()}
        with torch.autocast("cuda", dtype=torch.bfloat16):
            lg = model(b["src"], b["dec"])
        nll, ok = june_loss(lg, b["labels"], b["flat"], tok)
        tot += nll.sum().item()
        n += ok.sum().item()
    return tot / n


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, default=Path("research/data/june_processed"))
    ap.add_argument("--out", type=Path, default=Path("research/runs/june_v1"))
    ap.add_argument("--epochs", type=int, default=12)
    ap.add_argument("--samples", type=int, default=131072)
    ap.add_argument("--batch", type=int, default=256)
    ap.add_argument("--lr", type=float, default=8e-4)
    ap.add_argument("--workers", type=int, default=12)
    ap.add_argument("--steps", type=int, default=0, help="stop early after this many steps (a speed test)")
    args = ap.parse_args()
    random.seed(1), np.random.seed(1), torch.manual_seed(1)
    torch.backends.cuda.matmul.allow_tf32 = True

    tok = JuneTokens()
    train_songs = load(args.data / "train.pkl")
    val_songs = load(args.data / "validation.pkl")
    edges = quartiles(train_songs)
    train = JuneBars(train_songs, tok, edges)
    print("groups", dict(train.group_bars), "vocab", len(tok), "edges", edges, flush=True)
    vals = {m: JuneBars(val_songs, tok, edges, m, 6000) for m in ("ctrl", "auto", "cold")}
    human = [s for s in val_songs if s["src"] == "gmd"]
    vals["gmd"] = JuneBars(human, tok, edges, "ctrl", 3000)
    dl = DataLoader(train, batch_sampler=LengthBatches(train, args.batch, args.samples), num_workers=args.workers, collate_fn=collate, pin_memory=True, persistent_workers=True, prefetch_factor=4)
    vdl = {m: DataLoader(d, 384, num_workers=3, collate_fn=collate, persistent_workers=True) for m, d in vals.items()}

    model = June(len(tok)).cuda()
    ema = copy.deepcopy(model).eval()
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, betas=(0.9, 0.95), weight_decay=0.05, fused=True)
    total = args.epochs * len(dl)
    warm = max(200, total // 25)
    sched = torch.optim.lr_scheduler.LambdaLR(opt, lambda s: (s + 1) / warm if s < warm else 0.05 + 0.95 * 0.5 * (1 + math.cos(math.pi * (s - warm) / max(1, total - warm))))
    print(f"{sum(p.numel() for p in model.parameters()):,} parameters, {len(train):,} bars, {total} steps", flush=True)
    args.out.mkdir(parents=True, exist_ok=True)

    best, hist, step, t0 = 1e9, [], 0, time.time()
    for ep in range(1, args.epochs + 1):
        model.train()
        run, te = 0.0, time.time()
        for b in dl:
            b = {k: v.cuda(non_blocking=True) for k, v in b.items()}
            with torch.autocast("cuda", dtype=torch.bfloat16):
                lg = model(b["src"], b["dec"])
            nll, ok = june_loss(lg, b["labels"], b["flat"], tok)
            loss = nll.sum() / ok.sum()
            opt.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            opt.step()
            sched.step()
            step += 1
            if step == 30:
                torch.cuda.synchronize()
                t30 = time.time()
            k = min(0.999, (step + 1) / (step + 10))
            with torch.no_grad():
                torch._foreach_lerp_(list(ema.parameters()), list(model.parameters()), 1 - k)
            run += loss.detach()
            if args.steps and step >= args.steps:
                print(f"{float(run) / step:.3f} loss, {(step - 30) / (time.time() - t30):.1f} steps/s")
                return
        val = {m: score(ema, d, tok) for m, d in vdl.items()}
        rec = {"epoch": ep, "train": float(run) / len(dl), **{f"val_{m}": v for m, v in val.items()}, "sec": round(time.time() - te, 1)}
        hist.append(rec)
        mean = (val["ctrl"] + val["auto"] + val["cold"] + val["gmd"]) / 4
        star = mean < best
        if star:
            best = mean
            torch.save({"config": model.config, "state": ema.state_dict(), "edges": edges, "epoch": ep, "val": val}, args.out / "best.pt")
        print(f"ep {ep:2d} train {rec['train']:.4f} | ppl " + " ".join(f"{m} {math.exp(v):.3f}" for m, v in val.items()) + f" | {rec['sec']}s{' *' if star else ''}", flush=True)
        (args.out / "train_summary.json").write_text(json.dumps({"params": sum(p.numel() for p in model.parameters()), "minutes": round((time.time() - t0) / 60, 1), "history": hist}, indent=1))


if __name__ == "__main__":
    main()
