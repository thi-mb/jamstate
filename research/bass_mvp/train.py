"""Train one of the three bass accompaniment architectures on Slakh2100 MIDI.

Uses bfloat16 mixed precision on GPU, AdamW with cosine LR schedule and warmup,
identical data splits and target loss across all architectures.
"""

from __future__ import annotations

import argparse
import json
import math
import random
import time
from pathlib import Path

import numpy as np
import torch
from torch.utils.data import DataLoader

from dataset import SlakhBassDataset, make_collate_fn
from models import build_model, count_parameters
from tokenizer import RemiPlusTokenizer


def seed_all(seed: int) -> None:
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    torch.cuda.manual_seed_all(seed)


@torch.no_grad()
def evaluate_loss(model: torch.nn.Module, loader: DataLoader, device: torch.device, use_amp: bool) -> dict:
    model.eval()
    total_loss = 0.0
    total_tokens = 0
    change_loss = 0.0
    change_tokens = 0
    steady_loss = 0.0
    steady_tokens = 0

    for batch in loader:
        labels = batch["labels"].to(device, non_blocking=True)
        is_change = batch["is_chord_change"].to(device, non_blocking=True)

        with torch.amp.autocast("cuda", dtype=torch.bfloat16, enabled=use_amp):
            if model.arch_type == "encdec":
                logits, _ = model(
                    batch["src_ids"].to(device, non_blocking=True),
                    batch["src_pad_mask"].to(device, non_blocking=True),
                    batch["dec_ids"].to(device, non_blocking=True),
                )
            else:
                logits, _ = model(batch["input_ids"].to(device, non_blocking=True))

            per_tok = torch.nn.functional.cross_entropy(
                logits.reshape(-1, logits.size(-1)),
                labels.reshape(-1),
                ignore_index=-100,
                reduction="none",
            ).view(labels.shape)

        valid = labels != -100
        total_loss += float(per_tok[valid].sum().item())
        total_tokens += int(valid.sum().item())

        chg_mask = valid & is_change.unsqueeze(1)
        std_mask = valid & (~is_change).unsqueeze(1)
        change_loss += float(per_tok[chg_mask].sum().item())
        change_tokens += int(chg_mask.sum().item())
        steady_loss += float(per_tok[std_mask].sum().item())
        steady_tokens += int(std_mask.sum().item())

    avg = total_loss / max(total_tokens, 1)
    avg_chg = change_loss / max(change_tokens, 1)
    avg_std = steady_loss / max(steady_tokens, 1)
    return {
        "loss": avg,
        "ppl": math.exp(min(avg, 20.0)),
        "change_loss": avg_chg,
        "change_ppl": math.exp(min(avg_chg, 20.0)),
        "steady_loss": avg_std,
        "steady_ppl": math.exp(min(avg_std, 20.0)),
        "tokens": total_tokens,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--arch", choices=["gpt_decoder", "encdec_crossattn", "compact_fast"], required=True)
    parser.add_argument("--data-dir", type=Path, default=Path("research/data/slakh_processed"))
    parser.add_argument("--out-dir", type=Path, default=Path("research/runs"))
    parser.add_argument("--epochs", type=int, default=12)
    parser.add_argument("--batch-size", type=int, default=64)
    parser.add_argument("--lr", type=float, default=6e-4)
    parser.add_argument("--weight-decay", type=float, default=0.05)
    parser.add_argument("--workers", type=int, default=6)
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()

    seed_all(args.seed)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    use_amp = device.type == "cuda"
    if device.type == "cuda":
        torch.backends.cuda.matmul.allow_tf32 = True
        torch.backends.cudnn.allow_tf32 = True

    tok = RemiPlusTokenizer()
    model = build_model(args.arch, tok.vocab_size).to(device)
    n_params = count_parameters(model)

    run_dir = args.out_dir / args.arch
    run_dir.mkdir(parents=True, exist_ok=True)

    train_ds = SlakhBassDataset(args.data_dir / "train.pkl", tok, mode="train")
    val_ds = SlakhBassDataset(args.data_dir / "validation.pkl", tok, mode="val")
    collate = make_collate_fn(tok.pad_id, tok.role_ids["BASS"], model.arch_type)

    train_loader = DataLoader(
        train_ds,
        batch_size=args.batch_size,
        shuffle=True,
        num_workers=args.workers,
        pin_memory=(device.type == "cuda"),
        persistent_workers=(args.workers > 0),
        collate_fn=collate,
        drop_last=True,
    )
    val_loader = DataLoader(
        val_ds,
        batch_size=args.batch_size,
        shuffle=False,
        num_workers=max(2, args.workers // 2),
        pin_memory=(device.type == "cuda"),
        persistent_workers=(args.workers > 0),
        collate_fn=collate,
    )

    optimizer = torch.optim.AdamW(
        model.parameters(),
        lr=args.lr,
        betas=(0.9, 0.95),
        weight_decay=args.weight_decay,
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
        f"=== Training {args.arch} | params={n_params:,} | device={device} | "
        f"train_windows={len(train_ds):,} | val_windows={len(val_ds):,} | "
        f"steps/epoch={len(train_loader)} ==="
    )

    history: list[dict] = []
    best_val_loss = float("inf")
    global_step = 0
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
                if model.arch_type == "encdec":
                    _, loss = model(
                        batch["src_ids"].to(device, non_blocking=True),
                        batch["src_pad_mask"].to(device, non_blocking=True),
                        batch["dec_ids"].to(device, non_blocking=True),
                        labels=labels,
                    )
                else:
                    _, loss = model(
                        batch["input_ids"].to(device, non_blocking=True),
                        labels=labels,
                    )
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            optimizer.step()
            scheduler.step()

            ep_loss += float(loss.item())
            ep_batches += 1
            global_step += 1
            if ep_batches % 400 == 0:
                print(
                    f"  [ep {epoch} step {ep_batches}/{len(train_loader)}] "
                    f"loss={ep_loss/ep_batches:.4f} | elapsed={time.time()-t_ep:.1f}s",
                    flush=True,
                )

        train_loss = ep_loss / max(ep_batches, 1)
        val_metrics = evaluate_loss(model, val_loader, device, use_amp)
        ep_sec = time.time() - t_ep
        lr_now = scheduler.get_last_lr()[0]

        rec = {
            "epoch": epoch,
            "train_loss": train_loss,
            "val_loss": val_metrics["loss"],
            "val_ppl": val_metrics["ppl"],
            "val_change_ppl": val_metrics["change_ppl"],
            "val_steady_ppl": val_metrics["steady_ppl"],
            "lr": lr_now,
            "epoch_sec": round(ep_sec, 1),
        }
        history.append(rec)

        improved = ""
        if val_metrics["loss"] < best_val_loss:
            best_val_loss = val_metrics["loss"]
            improved = " *best*"
            torch.save(
                {
                    "arch": args.arch,
                    "n_params": n_params,
                    "epoch": epoch,
                    "val_metrics": val_metrics,
                    "state_dict": model.state_dict(),
                },
                run_dir / "best.pt",
            )

        print(
            f"Epoch {epoch:2d}/{args.epochs} | train={train_loss:.4f} | "
            f"val={val_metrics['loss']:.4f} (ppl={val_metrics['ppl']:.2f}, "
            f"chg={val_metrics['change_ppl']:.2f}, std={val_metrics['steady_ppl']:.2f}) | "
            f"lr={lr_now:.2e} | {ep_sec:.1f}s{improved}",
            flush=True,
        )

    total_sec = time.time() - t_start
    summary = {
        "arch": args.arch,
        "n_params": n_params,
        "best_val_loss": best_val_loss,
        "best_val_ppl": math.exp(min(best_val_loss, 20.0)),
        "total_train_sec": round(total_sec, 1),
        "history": history,
    }
    with open(run_dir / "train_summary.json", "w") as f:
        json.dump(summary, f, indent=2)
    print(f"Done {args.arch} in {total_sec:.1f}s | best_val_loss={best_val_loss:.4f} (ppl={summary['best_val_ppl']:.2f})")


if __name__ == "__main__":
    main()
