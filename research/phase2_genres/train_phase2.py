"""Phase 2 Continue-Training: warm-start encdec_v2_ctrl on 6-genre Lakh MIDI with balanced sampling."""

from __future__ import annotations

import argparse
import json
import math
import random
import sys
import time
from collections import defaultdict
from pathlib import Path

import numpy as np
import torch
from torch.utils.data import DataLoader, WeightedRandomSampler

sys.path.append(str(Path(__file__).resolve().parent.parent / "bass_v2"))
sys.path.append(str(Path(__file__).resolve().parent.parent / "bass_mvp"))

from ctrl_models import ControllableEncDecBass, count_parameters  # noqa: E402
from ctrl_tokenizer import ControllableRemiTokenizer  # noqa: E402
from genre_dataset import GenreBassDataset, make_genre_collate  # noqa: E402


def seed_all(seed: int) -> None:
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    torch.cuda.manual_seed_all(seed)


@torch.no_grad()
def eval_by_genre(model: torch.nn.Module, loader: DataLoader, device: torch.device, use_amp: bool) -> dict:
    model.eval()
    tot_loss = 0.0
    tot_tok = 0
    g_loss = defaultdict(float)
    g_tok = defaultdict(int)

    for batch in loader:
        labels = batch["labels"].to(device, non_blocking=True)
        with torch.amp.autocast("cuda", dtype=torch.bfloat16, enabled=use_amp):
            logits, _ = model(
                batch["src_ids"].to(device, non_blocking=True),
                batch["src_pad_mask"].to(device, non_blocking=True),
                batch["dec_ids"].to(device, non_blocking=True),
            )
            per_tok = torch.nn.functional.cross_entropy(
                logits.reshape(-1, logits.size(-1)),
                labels.reshape(-1),
                ignore_index=-100,
                reduction="none",
            ).view(labels.shape)

        valid = labels != -100
        tot_loss += float(per_tok[valid].sum().item())
        tot_tok += int(valid.sum().item())

        row_loss = (per_tok * valid.float()).sum(dim=1).cpu().tolist()
        row_tok = valid.sum(dim=1).cpu().tolist()
        for st, rl, rt in zip(batch["styles"], row_loss, row_tok):
            g_loss[st] += rl
            g_tok[st] += rt

    overall = tot_loss / max(tot_tok, 1)
    by_genre = {}
    for g in sorted(g_tok.keys()):
        gl = g_loss[g] / max(g_tok[g], 1)
        by_genre[g] = {"loss": gl, "ppl": math.exp(min(gl, 20.0)), "tokens": g_tok[g]}
    return {
        "loss": overall,
        "ppl": math.exp(min(overall, 20.0)),
        "tokens": tot_tok,
        "by_genre": by_genre,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", type=Path, default=Path("research/data/lakh_processed"))
    parser.add_argument("--init-ckpt", type=Path, default=Path("research/runs/encdec_v2_ctrl/best.pt"))
    parser.add_argument("--out-dir", type=Path, default=Path("research/runs/encdec_phase2_genres"))
    parser.add_argument("--epochs", type=int, default=6)
    parser.add_argument("--samples-per-epoch", type=int, default=102400)
    parser.add_argument("--batch-size", type=int, default=64)
    parser.add_argument("--lr", type=float, default=5e-4)
    parser.add_argument("--workers", type=int, default=6)
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()

    seed_all(args.seed)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    use_amp = device.type == "cuda"
    if device.type == "cuda":
        torch.backends.cuda.matmul.allow_tf32 = True
        torch.backends.cudnn.allow_tf32 = True

    tok = ControllableRemiTokenizer()
    model = ControllableEncDecBass(tok.vocab_size).to(device)
    n_params = count_parameters(model)

    # Warm-start from Phase 1 controllable EncDec!
    if args.init_ckpt.exists():
        ckpt = torch.load(args.init_ckpt, map_location=device, weights_only=False)
        model.load_state_dict(ckpt["state_dict"])
        print(f"Warm-started from Phase 1 checkpoint: {args.init_ckpt} (epoch {ckpt.get('epoch')})")

    args.out_dir.mkdir(parents=True, exist_ok=True)
    collate = make_genre_collate(tok.pad_id)

    train_ds = GenreBassDataset(args.data_dir / "train.pkl", tok, mode="train")
    val_styled_ds = GenreBassDataset(args.data_dir / "validation.pkl", tok, mode="val_styled_auto")
    val_gen_ds = GenreBassDataset(args.data_dir / "validation.pkl", tok, mode="val_general_auto")
    val_ctrl_ds = GenreBassDataset(args.data_dir / "validation.pkl", tok, mode="val_styled_ctrl")

    weights = train_ds.sample_weights(power=0.75)
    sampler = WeightedRandomSampler(weights, num_samples=args.samples_per_epoch, replacement=True)

    train_loader = DataLoader(
        train_ds, batch_size=args.batch_size, sampler=sampler,
        num_workers=args.workers, pin_memory=(device.type == "cuda"),
        persistent_workers=(args.workers > 0), collate_fn=collate, drop_last=True,
    )
    val_styled_loader = DataLoader(val_styled_ds, batch_size=64, shuffle=False, num_workers=3, collate_fn=collate)
    val_gen_loader = DataLoader(val_gen_ds, batch_size=64, shuffle=False, num_workers=3, collate_fn=collate)
    val_ctrl_loader = DataLoader(val_ctrl_ds, batch_size=64, shuffle=False, num_workers=3, collate_fn=collate)

    optimizer = torch.optim.AdamW(
        model.parameters(), lr=args.lr, betas=(0.9, 0.95), weight_decay=0.05,
        fused=(device.type == "cuda"),
    )
    total_steps = args.epochs * len(train_loader)
    warmup_steps = max(100, int(0.05 * total_steps))

    def lr_lambda(step: int) -> float:
        if step < warmup_steps:
            return float(step + 1) / float(warmup_steps)
        prog = (step - warmup_steps) / max(1, total_steps - warmup_steps)
        return 0.1 + 0.9 * 0.5 * (1.0 + math.cos(math.pi * prog))

    scheduler = torch.optim.lr_scheduler.LambdaLR(optimizer, lr_lambda)

    print(
        f"=== Phase 2 Training encdec_phase2_genres | params={n_params:,} | "
        f"train_pool={len(train_ds):,} | balanced/epoch={args.samples_per_epoch:,} | "
        f"val={len(val_styled_ds):,} | genres={dict(train_ds.genre_window_counts)} ==="
    )

    best_score = float("inf")
    history = []
    t_start = time.time()

    for epoch in range(1, args.epochs + 1):
        model.train()
        ep_loss = 0.0
        ep_batches = 0
        t_ep = time.time()

        for batch in train_loader:
            optimizer.zero_grad(set_to_none=True)
            labels = batch["labels"].to(device, non_blocking=True)
            with torch.amp.autocast("cuda", dtype=torch.bfloat16, enabled=use_amp):
                _, loss = model(
                    batch["src_ids"].to(device, non_blocking=True),
                    batch["src_pad_mask"].to(device, non_blocking=True),
                    batch["dec_ids"].to(device, non_blocking=True),
                    labels=labels,
                )
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            optimizer.step()
            scheduler.step()

            ep_loss += float(loss.item())
            ep_batches += 1
            if ep_batches % 400 == 0:
                print(
                    f"  [ep {epoch} step {ep_batches}/{len(train_loader)}] "
                    f"loss={ep_loss/ep_batches:.4f} | elapsed={time.time()-t_ep:.1f}s",
                    flush=True,
                )

        train_loss = ep_loss / max(ep_batches, 1)
        m_styled = eval_by_genre(model, val_styled_loader, device, use_amp)
        m_gen = eval_by_genre(model, val_gen_loader, device, use_amp)
        m_ctrl = eval_by_genre(model, val_ctrl_loader, device, use_amp)
        ep_sec = time.time() - t_ep
        lr_now = scheduler.get_last_lr()[0]

        rec = {
            "epoch": epoch,
            "train_loss": train_loss,
            "val_styled_ppl": m_styled["ppl"],
            "val_general_ppl": m_gen["ppl"],
            "val_ctrl_ppl": m_ctrl["ppl"],
            "style_gain_nats": m_gen["loss"] - m_styled["loss"],
            "by_genre_ppl": {g: round(v["ppl"], 3) for g, v in m_styled["by_genre"].items()},
            "lr": lr_now,
            "epoch_sec": round(ep_sec, 1),
        }
        history.append(rec)

        tag = ""
        score = 0.5 * (m_styled["loss"] + m_ctrl["loss"])
        if score < best_score:
            best_score = score
            tag = " *best*"
            torch.save(
                {
                    "arch": "encdec_phase2_genres",
                    "n_params": n_params,
                    "epoch": epoch,
                    "val_styled": m_styled,
                    "val_general": m_gen,
                    "val_ctrl": m_ctrl,
                    "state_dict": model.state_dict(),
                },
                args.out_dir / "best.pt",
            )

        g_str = " ".join(f"{g}:{v:.2f}" for g, v in rec["by_genre_ppl"].items())
        print(
            f"Epoch {epoch:2d}/{args.epochs} | train={train_loss:.4f} | "
            f"styled={m_styled['ppl']:.2f} vs gen={m_gen['ppl']:.2f} | ctrl={m_ctrl['ppl']:.2f} | "
            f"[{g_str}] | {ep_sec:.1f}s{tag}",
            flush=True,
        )

    summary = {
        "arch": "encdec_phase2_genres",
        "n_params": n_params,
        "total_train_sec": round(time.time() - t_start, 1),
        "history": history,
    }
    with open(args.out_dir / "train_summary.json", "w") as f:
        json.dump(summary, f, indent=2)
    print(f"Done encdec_phase2_genres in {summary['total_train_sec']}s")


if __name__ == "__main__":
    main()
