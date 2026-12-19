"""Compact Controllable EncDec-CrossAttn (~5.2M params) with split-temperature & CFG decoding.

Architecture:
- Bidirectional Band Encoder: d_model=256, n_heads=4, d_ff=640, 3 layers (RoPE, RMSNorm, SwiGLU)
- Causal Cross-Attention Bass Decoder: d_model=256, n_heads=4, d_ff=640, 3 layers
- Target control prefix [TARGET_BAR, CHORD_N, ENERGY_N, MOVEMENT_N, ROLE:BASS] fed to BOTH
  encoder tail and decoder prefix for crystal-clear control adherence.
- Split-temperature decoding (tight POS for kick lock, expressive PITCH for fifths/walks)
  plus optional Classifier-Free Guidance (cfg_scale > 1.0) against <ENERGY:AUTO>/<MOVEMENT:AUTO>.
"""

from __future__ import annotations

import sys
from pathlib import Path

import torch
import torch.nn as nn
import torch.nn.functional as F

sys.path.append(str(Path(__file__).resolve().parent.parent / "bass_mvp"))
from models import CrossDecoderBlock, EncoderBlock, RMSNorm, RotaryEmbedding, _sample_from_allowed  # noqa: E402
from ctrl_tokenizer import ControllableRemiTokenizer  # noqa: E402


class ControllableEncDecBass(nn.Module):
    def __init__(
        self,
        vocab_size: int,
        d_model: int = 256,
        n_heads: int = 4,
        d_ff: int = 640,
        n_enc_layers: int = 3,
        n_dec_layers: int = 3,
        dropout: float = 0.1,
        max_seq_len: int = 640,
    ) -> None:
        super().__init__()
        self.d_model = d_model
        self.tok_emb = nn.Embedding(vocab_size, d_model)
        self.emb_drop = nn.Dropout(dropout)
        self.rope = RotaryEmbedding(d_model // n_heads, max_seq_len=max_seq_len)
        self.enc_layers = nn.ModuleList(
            [EncoderBlock(d_model, n_heads, d_ff, dropout) for _ in range(n_enc_layers)]
        )
        self.enc_norm = RMSNorm(d_model)
        self.dec_layers = nn.ModuleList(
            [CrossDecoderBlock(d_model, n_heads, d_ff, dropout) for _ in range(n_dec_layers)]
        )
        self.dec_norm = RMSNorm(d_model)
        self.lm_head = nn.Linear(d_model, vocab_size, bias=False)
        self.lm_head.weight = self.tok_emb.weight
        self.apply(self._init_weights)

    def _init_weights(self, m: nn.Module) -> None:
        if isinstance(m, (nn.Linear, nn.Embedding)):
            nn.init.normal_(m.weight, mean=0.0, std=0.02)

    def encode(self, src_ids: torch.Tensor, src_pad_mask: torch.Tensor | None = None) -> torch.Tensor:
        h = self.emb_drop(self.tok_emb(src_ids))
        for layer in self.enc_layers:
            h = layer(h, self.rope, pad_mask=src_pad_mask)
        return self.enc_norm(h)

    def forward(
        self,
        src_ids: torch.Tensor,
        src_pad_mask: torch.Tensor,
        dec_ids: torch.Tensor,
        labels: torch.Tensor | None = None,
    ):
        mem = self.encode(src_ids, src_pad_mask=src_pad_mask)
        x = self.emb_drop(self.tok_emb(dec_ids))
        for layer in self.dec_layers:
            x, _ = layer(x, mem, self.rope, mem_pad_mask=src_pad_mask)
        logits = self.lm_head(self.dec_norm(x))
        loss = None
        if labels is not None:
            loss = F.cross_entropy(logits.reshape(-1, logits.size(-1)), labels.reshape(-1), ignore_index=-100)
        return logits, loss

    @torch.no_grad()
    def generate_bar(
        self,
        src_ids: list[int],
        dec_prefix: list[int],
        tok: ControllableRemiTokenizer,
        temp_pos: float = 0.65,
        temp_pitch: float = 0.95,
        temp_vel: float = 0.75,
        temp_dur: float = 0.75,
        top_p: float = 0.92,
        max_notes: int = 24,
        uncond_src_ids: list[int] | None = None,
        uncond_dec_prefix: list[int] | None = None,
        cfg_scale: float = 1.0,
    ) -> list[int]:
        """Fast cached generation with split temperatures and optional Classifier-Free Guidance."""
        device = next(self.parameters()).device
        use_cfg = (cfg_scale > 1.001) and (uncond_src_ids is not None) and (uncond_dec_prefix is not None)

        if use_cfg:
            # Batch conditional (0) and unconditional (1) together in a single forward pass!
            assert len(src_ids) == len(uncond_src_ids) and len(dec_prefix) == len(uncond_dec_prefix)
            src = torch.tensor([src_ids, uncond_src_ids], dtype=torch.long, device=device)
            pref = torch.tensor([dec_prefix, uncond_dec_prefix], dtype=torch.long, device=device)
        else:
            src = torch.tensor([src_ids], dtype=torch.long, device=device)
            pref = torch.tensor([dec_prefix], dtype=torch.long, device=device)

        mem = self.encode(src, src_pad_mask=None)
        cross_kvs = [layer.cross_attn.project_kv(mem) for layer in self.dec_layers]
        self_caches = [None for _ in self.dec_layers]

        # Prefill 5-token decoder prefix
        h = self.tok_emb(pref)
        for i, layer in enumerate(self.dec_layers):
            h, self_caches[i] = layer(
                h, mem, self.rope, mem_pad_mask=None, self_kv_cache=None, cross_kv_cache=cross_kvs[i], offset=0
            )
        raw_logits = self.lm_head(self.dec_norm(h[:, -1, :]))
        logits = (raw_logits[1] + cfg_scale * (raw_logits[0] - raw_logits[1])) if use_cfg else raw_logits[0]
        offset = pref.shape[1]

        def step_fn(next_id: int, cur_off: int) -> torch.Tensor:
            if use_cfg:
                t = torch.tensor([[next_id], [next_id]], dtype=torch.long, device=device)
            else:
                t = torch.tensor([[next_id]], dtype=torch.long, device=device)
            hh = self.tok_emb(t)
            for i, layer in enumerate(self.dec_layers):
                hh, self_caches[i] = layer(
                    hh, mem, self.rope, mem_pad_mask=None, self_kv_cache=self_caches[i], cross_kv_cache=cross_kvs[i], offset=cur_off
                )
            rl = self.lm_head(self.dec_norm(hh[:, -1, :]))
            return (rl[1] + cfg_scale * (rl[0] - rl[1])) if use_cfg else rl[0]

        # Strict 4-token grammar with split temperatures!
        generated: list[int] = []
        last_pos = -1
        notes = 0
        while notes < max_notes:
            valid_pos = [tok.pos_ids[p] for p in range(last_pos + 1, len(tok.pos_ids))]
            tid = _sample_from_allowed(logits, [tok.eos_id] + valid_pos, temp_pos, top_p)
            generated.append(tid)
            if tid == tok.eos_id:
                break
            last_pos = tok.pos_id_to_val[tid]
            logits = step_fn(tid, offset)
            offset += 1

            tid = _sample_from_allowed(logits, tok.bass_pitch_token_ids, temp_pitch, top_p)
            generated.append(tid)
            logits = step_fn(tid, offset)
            offset += 1

            tid = _sample_from_allowed(logits, tok.vel_ids, temp_vel, top_p)
            generated.append(tid)
            logits = step_fn(tid, offset)
            offset += 1

            tid = _sample_from_allowed(logits, tok.dur_ids, temp_dur, top_p)
            generated.append(tid)
            logits = step_fn(tid, offset)
            offset += 1
            notes += 1

        if not generated or generated[-1] != tok.eos_id:
            generated.append(tok.eos_id)
        return generated


def count_parameters(model: nn.Module) -> int:
    return sum(p.numel() for p in model.parameters() if p.requires_grad)
