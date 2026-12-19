"""Train v2 Compact Controllable EncDec-CrossAttn (~5.2M params) on Slakh2100 MIDI."""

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

from ctrl_dataset import ControllableBassDataset, make_encdec_collate
from ctrl_models import ControllableEncDecBass, count_parameters
from ctrl_tokenizer import ControllableRemiTokenizer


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
        total_loss += float(per_tok[valid].sum().item())
        total_tokens += int(valid.sum().item())
    avg = total_loss / max(total_tokens, 1)
    return {"loss": avg, "ppl": math.exp(min(avg, 20.0)), "tokens": total_tokens}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", type=Path, default=Path("research/data/slakh_processed"))
    parser.add_argument("--out-dir", type=Path, default=Path("research/runs/encdec_v2_ctrl"))
    parser.add_argument("--epochs", type=int, default=6)
    parser.add_argument("--batch-size", type=int, default=64)
    parser.add_argument("--lr", type=float, default=1e-3)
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
    args.out_dir.mkdir(parents=True, exist_ok=True)

    collate = make_encdec_collate(tok.pad_id)
    train_ds = ControllableBassDataset(args.data_dir / "train.pkl", tok, mode="train")
    val_ctrl_ds = ControllableBassDataset(args.data_dir / "validation.pkl", tok, mode="val_controlled")
    val_auto_ds = ControllableBassDataset(args.data_dir / "validation.pkl", tok, mode="val_auto")

    train_loader = DataLoader(
        train_ds, batch_size=args.batch_size, shuffle=True,
        num_workers=args.workers, pin_memory=(device.type == "cuda"),
        persistent_workers=(args.workers > 0), collate_fn=collate, drop_last=True,
    )
    val_ctrl_loader = DataLoader(
        val_ctrl_ds, batch_size=args.batch_size, shuffle=False,
        num_workers=max(2, args.workers // 2), pin_memory=(device.type == "cuda"),
        persistent_workers=(args.workers > 0), collate_fn=collate,
    )
    val_auto_loader = DataLoader(
        val_auto_ds, batch_size=args.batch_size, shuffle=False,
        num_workers=max(2, args.workers // 2), pin_memory=(device.type == "cuda"),
        persistent_workers=(args.workers > 0), collate_fn=collate,
    )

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
        f"=== Training encdec_v2_ctrl | params={n_params:,} | vocab={tok.vocab_size} | "
        f"train_windows={len(train_ds):,} | steps/epoch={len(train_loader)} ==="
    )

    best_val = float("inf")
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
        m_ctrl = evaluate_loss(model, val_ctrl_loader, device, use_amp)
        m_auto = evaluate_loss(model, val_auto_loader, device, use_amp)
        ep_sec = time.time() - t_ep
        lr_now = scheduler.get_last_lr()[0]

        rec = {
            "epoch": epoch,
            "train_loss": train_loss,
            "val_ctrl_loss": m_ctrl["loss"],
            "val_ctrl_ppl": m_ctrl["ppl"],
            "val_auto_loss": m_auto["loss"],
            "val_auto_ppl": m_auto["ppl"],
            "lr": lr_now,
            "epoch_sec": round(ep_sec, 1),
        }
        history.append(rec)

        tag = ""
        # Track combined average of controlled + organic validation loss
        score = 0.5 * (m_ctrl["loss"] + m_auto["loss"])
        if score < best_val:
            best_val = score
            tag = " *best*"
            torch.save(
                {
                    "arch": "encdec_v2_ctrl",
                    "n_params": n_params,
                    "epoch": epoch,
                    "val_ctrl": m_ctrl,
                    "val_auto": m_auto,
                    "state_dict": model.state_dict(),
                },
                args.out_dir / "best.pt",
            )

        print(
            f"Epoch {epoch:2d}/{args.epochs} | train={train_loss:.4f} | "
            f"val_ctrl={m_ctrl['loss']:.4f} (ppl={m_ctrl['ppl']:.2f}) | "
            f"val_auto={m_auto['loss']:.4f} (ppl={m_auto['ppl']:.2f}) | "
            f"lr={lr_now:.2e} | {ep_sec:.1f}s{tag}",
            flush=True,
        )

    summary = {
        "arch": "encdec_v2_ctrl",
        "n_params": n_params,
        "total_train_sec": round(time.time() - t_start, 1),
        "history": history,
    }
    with open(args.out_dir / "train_summary.json", "w") as f:
        json.dump(summary, f, indent=2)
    print(f"Done encdec_v2_ctrl in {summary['total_train_sec']}s")


if __name__ == "__main__":
    main()
