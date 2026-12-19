"""Three symbolic multi-track bass accompaniment architectures:

1. gpt_decoder (~12.4M params):
   Modern causal Decoder-Only Transformer (RoPE, RMSNorm, SwiGLU) over bar-interleaved REMI+ tokens.
2. encdec_crossattn (~12.4M params):
   Bidirectional Band Encoder + Causal Cross-Attention Bass Decoder (parameter-matched to gpt_decoder).
3. compact_fast (~2.3M params):
   Lightweight causal RoPE Transformer to map the quality-vs-latency frontier for real-time/browser use.

All models support fast cached autoregressive generation with strict REMI+ bass grammar enforcement.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import torch
import torch.nn as nn
import torch.nn.functional as F

from tokenizer import RemiPlusTokenizer


class RMSNorm(nn.Module):
    def __init__(self, dim: int, eps: float = 1e-6) -> None:
        super().__init__()
        self.weight = nn.Parameter(torch.ones(dim))
        self.eps = eps

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return F.rms_norm(x, (x.shape[-1],), self.weight, self.eps)


class RotaryEmbedding(nn.Module):
    def __init__(self, head_dim: int, max_seq_len: int = 1024, base: float = 10000.0) -> None:
        super().__init__()
        inv_freq = 1.0 / (base ** (torch.arange(0, head_dim, 2).float() / head_dim))
        t = torch.arange(max_seq_len).float()
        freqs = torch.outer(t, inv_freq)
        self.register_buffer("cos", freqs.cos(), persistent=False)
        self.register_buffer("sin", freqs.sin(), persistent=False)

    def rotate(self, x: torch.Tensor, offset: int = 0) -> torch.Tensor:
        # x: (B, H, T, D)
        T = x.shape[2]
        cos = self.cos[offset : offset + T].unsqueeze(0).unsqueeze(0).to(x.dtype)
        sin = self.sin[offset : offset + T].unsqueeze(0).unsqueeze(0).to(x.dtype)
        x1, x2 = x[..., ::2], x[..., 1::2]
        out = torch.stack([x1 * cos - x2 * sin, x1 * sin + x2 * cos], dim=-1)
        return out.flatten(-2)


class SwiGLU(nn.Module):
    def __init__(self, dim: int, hidden_dim: int, dropout: float = 0.1) -> None:
        super().__init__()
        self.w12 = nn.Linear(dim, hidden_dim * 2, bias=False)
        self.w3 = nn.Linear(hidden_dim, dim, bias=False)
        self.drop = nn.Dropout(dropout)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        a, b = self.w12(x).chunk(2, dim=-1)
        return self.drop(self.w3(F.silu(a) * b))


class SelfAttention(nn.Module):
    def __init__(self, dim: int, n_heads: int, dropout: float = 0.1, causal: bool = True) -> None:
        super().__init__()
        assert dim % n_heads == 0
        self.n_heads = n_heads
        self.head_dim = dim // n_heads
        self.causal = causal
        self.qkv = nn.Linear(dim, dim * 3, bias=False)
        self.out = nn.Linear(dim, dim, bias=False)
        self.dropout = dropout
        self.resid_drop = nn.Dropout(dropout)

    def forward(
        self,
        x: torch.Tensor,
        rope: RotaryEmbedding,
        pad_mask: torch.Tensor | None = None,
        kv_cache: tuple[torch.Tensor, torch.Tensor] | None = None,
        offset: int = 0,
    ) -> tuple[torch.Tensor, tuple[torch.Tensor, torch.Tensor]]:
        B, T, C = x.shape
        q, k, v = self.qkv(x).chunk(3, dim=-1)
        q = q.view(B, T, self.n_heads, self.head_dim).transpose(1, 2)
        k = k.view(B, T, self.n_heads, self.head_dim).transpose(1, 2)
        v = v.view(B, T, self.n_heads, self.head_dim).transpose(1, 2)

        q = rope.rotate(q, offset=offset)
        k = rope.rotate(k, offset=offset)

        if kv_cache is not None:
            k = torch.cat([kv_cache[0], k], dim=2)
            v = torch.cat([kv_cache[1], v], dim=2)
        new_cache = (k, v)

        drop_p = self.dropout if self.training else 0.0
        if self.causal and kv_cache is None and pad_mask is None:
            y = F.scaled_dot_product_attention(q, k, v, is_causal=True, dropout_p=drop_p)
        elif self.causal and kv_cache is not None:
            # Incremental single/multi-step decoding with cached past keys
            y = F.scaled_dot_product_attention(q, k, v, is_causal=(T > 1), dropout_p=0.0)
        else:
            attn_mask = None
            if pad_mask is not None:
                # pad_mask: (B, S) True = ignore -> float mask (B, 1, 1, S)
                attn_mask = torch.zeros((B, 1, 1, k.shape[2]), device=x.device, dtype=q.dtype)
                attn_mask = attn_mask.masked_fill(pad_mask.unsqueeze(1).unsqueeze(2), float("-inf"))
            y = F.scaled_dot_product_attention(q, k, v, attn_mask=attn_mask, is_causal=False, dropout_p=drop_p)

        y = y.transpose(1, 2).contiguous().view(B, T, C)
        return self.resid_drop(self.out(y)), new_cache


class CrossAttention(nn.Module):
    def __init__(self, dim: int, n_heads: int, dropout: float = 0.1) -> None:
        super().__init__()
        self.n_heads = n_heads
        self.head_dim = dim // n_heads
        self.q_proj = nn.Linear(dim, dim, bias=False)
        self.kv_proj = nn.Linear(dim, dim * 2, bias=False)
        self.out = nn.Linear(dim, dim, bias=False)
        self.dropout = dropout
        self.resid_drop = nn.Dropout(dropout)

    def project_kv(self, mem: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
        B, S, C = mem.shape
        k, v = self.kv_proj(mem).chunk(2, dim=-1)
        k = k.view(B, S, self.n_heads, self.head_dim).transpose(1, 2)
        v = v.view(B, S, self.n_heads, self.head_dim).transpose(1, 2)
        return k, v

    def forward(
        self,
        x: torch.Tensor,
        mem: torch.Tensor,
        mem_pad_mask: torch.Tensor | None = None,
        kv_precomputed: tuple[torch.Tensor, torch.Tensor] | None = None,
    ) -> torch.Tensor:
        B, T, C = x.shape
        q = self.q_proj(x).view(B, T, self.n_heads, self.head_dim).transpose(1, 2)
        if kv_precomputed is not None:
            k, v = kv_precomputed
        else:
            k, v = self.project_kv(mem)

        attn_mask = None
        if mem_pad_mask is not None:
            attn_mask = torch.zeros((B, 1, 1, k.shape[2]), device=x.device, dtype=q.dtype)
            attn_mask = attn_mask.masked_fill(mem_pad_mask.unsqueeze(1).unsqueeze(2), float("-inf"))

        drop_p = self.dropout if self.training else 0.0
        y = F.scaled_dot_product_attention(q, k, v, attn_mask=attn_mask, dropout_p=drop_p)
        y = y.transpose(1, 2).contiguous().view(B, T, C)
        return self.resid_drop(self.out(y))


class DecoderBlock(nn.Module):
    def __init__(self, dim: int, n_heads: int, d_ff: int, dropout: float = 0.1) -> None:
        super().__init__()
        self.norm1 = RMSNorm(dim)
        self.attn = SelfAttention(dim, n_heads, dropout=dropout, causal=True)
        self.norm2 = RMSNorm(dim)
        self.ffn = SwiGLU(dim, d_ff, dropout=dropout)

    def forward(self, x: torch.Tensor, rope: RotaryEmbedding, kv_cache=None, offset: int = 0):
        h, new_cache = self.attn(self.norm1(x), rope, kv_cache=kv_cache, offset=offset)
        x = x + h
        x = x + self.ffn(self.norm2(x))
        return x, new_cache


class EncoderBlock(nn.Module):
    def __init__(self, dim: int, n_heads: int, d_ff: int, dropout: float = 0.1) -> None:
        super().__init__()
        self.norm1 = RMSNorm(dim)
        self.attn = SelfAttention(dim, n_heads, dropout=dropout, causal=False)
        self.norm2 = RMSNorm(dim)
        self.ffn = SwiGLU(dim, d_ff, dropout=dropout)

    def forward(self, x: torch.Tensor, rope: RotaryEmbedding, pad_mask: torch.Tensor | None = None):
        h, _ = self.attn(self.norm1(x), rope, pad_mask=pad_mask)
        x = x + h
        x = x + self.ffn(self.norm2(x))
        return x


class CrossDecoderBlock(nn.Module):
    def __init__(self, dim: int, n_heads: int, d_ff: int, dropout: float = 0.1) -> None:
        super().__init__()
        self.norm1 = RMSNorm(dim)
        self.self_attn = SelfAttention(dim, n_heads, dropout=dropout, causal=True)
        self.norm2 = RMSNorm(dim)
        self.cross_attn = CrossAttention(dim, n_heads, dropout=dropout)
        self.norm3 = RMSNorm(dim)
        self.ffn = SwiGLU(dim, d_ff, dropout=dropout)

    def forward(
        self,
        x: torch.Tensor,
        mem: torch.Tensor,
        rope: RotaryEmbedding,
        mem_pad_mask: torch.Tensor | None = None,
        self_kv_cache=None,
        cross_kv_cache=None,
        offset: int = 0,
    ):
        h, new_self_cache = self.self_attn(self.norm1(x), rope, kv_cache=self_kv_cache, offset=offset)
        x = x + h
        x = x + self.cross_attn(self.norm2(x), mem, mem_pad_mask=mem_pad_mask, kv_precomputed=cross_kv_cache)
        x = x + self.ffn(self.norm3(x))
        return x, new_self_cache


@dataclass
class ModelConfig:
    arch: str          # "gpt_decoder" | "encdec_crossattn" | "compact_fast"
    vocab_size: int
    d_model: int
    n_heads: int
    d_ff: int
    n_layers: int = 7        # for decoder-only
    n_enc_layers: int = 3    # for encdec
    n_dec_layers: int = 3    # for encdec
    dropout: float = 0.1
    max_seq_len: int = 768


class CausalDecoderBassModel(nn.Module):
    """Used for both gpt_decoder (~12.4M) and compact_fast (~2.3M)."""

    def __init__(self, cfg: ModelConfig) -> None:
        super().__init__()
        self.cfg = cfg
        self.arch_type = "decoder"
        self.tok_emb = nn.Embedding(cfg.vocab_size, cfg.d_model)
        self.emb_drop = nn.Dropout(cfg.dropout)
        self.rope = RotaryEmbedding(cfg.d_model // cfg.n_heads, max_seq_len=cfg.max_seq_len)
        self.layers = nn.ModuleList(
            [DecoderBlock(cfg.d_model, cfg.n_heads, cfg.d_ff, cfg.dropout) for _ in range(cfg.n_layers)]
        )
        self.norm = RMSNorm(cfg.d_model)
        self.lm_head = nn.Linear(cfg.d_model, cfg.vocab_size, bias=False)
        self.lm_head.weight = self.tok_emb.weight  # weight tying
        self.apply(self._init_weights)

    def _init_weights(self, m: nn.Module) -> None:
        if isinstance(m, (nn.Linear, nn.Embedding)):
            nn.init.normal_(m.weight, mean=0.0, std=0.02)

    def forward(self, input_ids: torch.Tensor, labels: torch.Tensor | None = None):
        x = self.emb_drop(self.tok_emb(input_ids))
        for layer in self.layers:
            x, _ = layer(x, self.rope)
        logits = self.lm_head(self.norm(x))
        loss = None
        if labels is not None:
            loss = F.cross_entropy(logits.reshape(-1, logits.size(-1)), labels.reshape(-1), ignore_index=-100)
        return logits, loss

    @torch.no_grad()
    def generate_bar(
        self,
        ctx_ids: list[int],
        tok: RemiPlusTokenizer,
        temperature: float = 0.85,
        top_p: float = 0.92,
        max_notes: int = 24,
    ) -> list[int]:
        device = next(self.parameters()).device
        x = torch.tensor([ctx_ids], dtype=torch.long, device=device)

        # Prefill context once with KV cache
        h = self.tok_emb(x)
        caches = []
        for layer in self.layers:
            h, c = layer(h, self.rope, kv_cache=None, offset=0)
            caches.append(c)
        logits = self.lm_head(self.norm(h[:, -1, :]))[0]
        offset = x.shape[1]

        return _decode_bass_grammar(
            first_logits=logits,
            step_fn=lambda next_id, cur_off: self._step_cached(next_id, caches, cur_off),
            start_offset=offset,
            tok=tok,
            temperature=temperature,
            top_p=top_p,
            max_notes=max_notes,
        )

    def _step_cached(self, token_id: int, caches: list, offset: int) -> torch.Tensor:
        device = next(self.parameters()).device
        x = torch.tensor([[token_id]], dtype=torch.long, device=device)
        h = self.tok_emb(x)
        for i, layer in enumerate(self.layers):
            h, caches[i] = layer(h, self.rope, kv_cache=caches[i], offset=offset)
        return self.lm_head(self.norm(h[:, -1, :]))[0]


class EncDecCrossAttnBassModel(nn.Module):
    """Bidirectional Band Encoder + Causal Cross-Attention Bass Decoder (~12.4M)."""

    def __init__(self, cfg: ModelConfig) -> None:
        super().__init__()
        self.cfg = cfg
        self.arch_type = "encdec"
        self.tok_emb = nn.Embedding(cfg.vocab_size, cfg.d_model)
        self.emb_drop = nn.Dropout(cfg.dropout)
        self.rope = RotaryEmbedding(cfg.d_model // cfg.n_heads, max_seq_len=cfg.max_seq_len)
        self.enc_layers = nn.ModuleList(
            [EncoderBlock(cfg.d_model, cfg.n_heads, cfg.d_ff, cfg.dropout) for _ in range(cfg.n_enc_layers)]
        )
        self.enc_norm = RMSNorm(cfg.d_model)
        self.dec_layers = nn.ModuleList(
            [CrossDecoderBlock(cfg.d_model, cfg.n_heads, cfg.d_ff, cfg.dropout) for _ in range(cfg.n_dec_layers)]
        )
        self.dec_norm = RMSNorm(cfg.d_model)
        self.lm_head = nn.Linear(cfg.d_model, cfg.vocab_size, bias=False)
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
        ctx_ids: list[int],
        tok: RemiPlusTokenizer,
        temperature: float = 0.85,
        top_p: float = 0.92,
        max_notes: int = 24,
    ) -> list[int]:
        device = next(self.parameters()).device
        src = torch.tensor([ctx_ids], dtype=torch.long, device=device)
        mem = self.encode(src, src_pad_mask=None)
        # Precompute cross-attention K/V once per layer!
        cross_kvs = [layer.cross_attn.project_kv(mem) for layer in self.dec_layers]
        self_caches = [None for _ in self.dec_layers]

        # Start token is <ROLE:BASS>
        start = torch.tensor([[tok.role_ids["BASS"]]], dtype=torch.long, device=device)
        h = self.tok_emb(start)
        for i, layer in enumerate(self.dec_layers):
            h, self_caches[i] = layer(
                h, mem, self.rope, mem_pad_mask=None, self_kv_cache=None, cross_kv_cache=cross_kvs[i], offset=0
            )
        logits = self.lm_head(self.dec_norm(h[:, -1, :]))[0]

        def step_fn(next_id: int, cur_off: int) -> torch.Tensor:
            t = torch.tensor([[next_id]], dtype=torch.long, device=device)
            hh = self.tok_emb(t)
            for i, layer in enumerate(self.dec_layers):
                hh, self_caches[i] = layer(
                    hh, mem, self.rope, mem_pad_mask=None, self_kv_cache=self_caches[i], cross_kv_cache=cross_kvs[i], offset=cur_off
                )
            return self.lm_head(self.dec_norm(hh[:, -1, :]))[0]

        return _decode_bass_grammar(
            first_logits=logits,
            step_fn=step_fn,
            start_offset=1,
            tok=tok,
            temperature=temperature,
            top_p=top_p,
            max_notes=max_notes,
        )


def _sample_from_allowed(
    logits: torch.Tensor,
    allowed_ids: list[int],
    temperature: float,
    top_p: float,
) -> int:
    sub = logits[allowed_ids].float()
    if temperature <= 1e-4:
        return allowed_ids[int(torch.argmax(sub).item())]
    sub = sub / temperature
    probs = F.softmax(sub, dim=-1)
    if top_p < 1.0:
        sorted_probs, sorted_idx = torch.sort(probs, descending=True)
        cdf = torch.cumsum(sorted_probs, dim=-1)
        keep = cdf - sorted_probs <= top_p
        sorted_probs = sorted_probs * keep.float()
        sorted_probs = sorted_probs / sorted_probs.sum().clamp_min(1e-8)
        choice_sorted = int(torch.multinomial(sorted_probs, 1).item())
        choice = int(sorted_idx[choice_sorted].item())
    else:
        choice = int(torch.multinomial(probs, 1).item())
    return allowed_ids[choice]


def _decode_bass_grammar(
    first_logits: torch.Tensor,
    step_fn,
    start_offset: int,
    tok: RemiPlusTokenizer,
    temperature: float,
    top_p: float,
    max_notes: int,
) -> list[int]:
    """Strict 4-token grammar decoding: ([POS > prev_pos] [BASS_PITCH] [VEL] [DUR])* <EOS>."""
    generated: list[int] = []
    logits = first_logits
    offset = start_offset
    last_pos = -1
    notes = 0

    while notes < max_notes:
        # State 0: POS (strictly greater than last_pos) or EOS
        valid_pos = [tok.pos_ids[p] for p in range(last_pos + 1, len(tok.pos_ids))]
        allowed = [tok.eos_id] + valid_pos
        tid = _sample_from_allowed(logits, allowed, temperature, top_p)
        generated.append(tid)
        if tid == tok.eos_id:
            break
        last_pos = tok.pos_id_to_val[tid]
        logits = step_fn(tid, offset)
        offset += 1

        # State 1: BASS PITCH
        tid = _sample_from_allowed(logits, tok.bass_pitch_token_ids, temperature, top_p)
        generated.append(tid)
        logits = step_fn(tid, offset)
        offset += 1

        # State 2: VEL
        tid = _sample_from_allowed(logits, tok.vel_ids, temperature, top_p)
        generated.append(tid)
        logits = step_fn(tid, offset)
        offset += 1

        # State 3: DUR
        tid = _sample_from_allowed(logits, tok.dur_ids, temperature, top_p)
        generated.append(tid)
        logits = step_fn(tid, offset)
        offset += 1
        notes += 1

    if not generated or generated[-1] != tok.eos_id:
        generated.append(tok.eos_id)
    return generated


def build_model(arch: str, vocab_size: int) -> nn.Module:
    if arch == "gpt_decoder":
        cfg = ModelConfig(
            arch=arch,
            vocab_size=vocab_size,
            d_model=384,
            n_heads=6,
            d_ff=1024,
            n_layers=7,
            dropout=0.1,
        )
        return CausalDecoderBassModel(cfg)
    if arch == "encdec_crossattn":
        cfg = ModelConfig(
            arch=arch,
            vocab_size=vocab_size,
            d_model=384,
            n_heads=6,
            d_ff=1024,
            n_enc_layers=3,
            n_dec_layers=3,
            dropout=0.1,
        )
        return EncDecCrossAttnBassModel(cfg)
    if arch == "compact_fast":
        cfg = ModelConfig(
            arch=arch,
            vocab_size=vocab_size,
            d_model=192,
            n_heads=4,
            d_ff=512,
            n_layers=5,
            dropout=0.1,
        )
        return CausalDecoderBassModel(cfg)
    raise ValueError(f"Unknown architecture: {arch}")


def count_parameters(model: nn.Module) -> int:
    return sum(p.numel() for p in model.parameters() if p.requires_grad)
