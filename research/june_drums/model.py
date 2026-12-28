"""June: the band encoder and cross-attention decoder that won Dom's bake-off, with batched constrained decoding.

`play` writes several versions of the same bar at once (with a fill, with a crash, a level up...) for the price of one,
so June is ready whatever the bandleader decides by the time the bar is due.
"""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

sys.path.append(str(Path(__file__).resolve().parent.parent / "bass_mvp"))
from models import CrossDecoderBlock, EncoderBlock, RMSNorm, RotaryEmbedding  # noqa: E402

from kit import D, FEET, N_DRUMS, N_SLOTS, N_VELS  # noqa: E402
from tokens import JuneTokens  # noqa: E402

_HANDS = np.array([d not in FEET for d in range(N_DRUMS)])
_CLASH = {D["openHat"]: D["hat"], D["bell"]: D["ride"]}


class June(nn.Module):
    def __init__(self, vocab: int, d: int = 256, heads: int = 4, ff: int = 640, enc: int = 3, dec: int = 4, dropout: float = 0.1) -> None:
        super().__init__()
        self.config = {"vocab": vocab, "d": d, "heads": heads, "ff": ff, "enc": enc, "dec": dec}
        self.emb = nn.Embedding(vocab, d)
        self.drop = nn.Dropout(dropout)
        self.rope = RotaryEmbedding(d // heads, max_seq_len=768)
        self.enc = nn.ModuleList(EncoderBlock(d, heads, ff, dropout) for _ in range(enc))
        self.enc_norm = RMSNorm(d)
        self.dec = nn.ModuleList(CrossDecoderBlock(d, heads, ff, dropout) for _ in range(dec))
        self.dec_norm = RMSNorm(d)
        self.head = nn.Linear(d, vocab, bias=False)
        self.head.weight = self.emb.weight
        for m in self.modules():
            if isinstance(m, (nn.Linear, nn.Embedding)):
                nn.init.normal_(m.weight, std=0.02)

    def encode(self, src: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
        pad = src == 0
        h = self.drop(self.emb(src))
        for layer in self.enc:
            h = layer(h, self.rope, pad_mask=pad)
        return self.enc_norm(h), pad

    def forward(self, src: torch.Tensor, dec: torch.Tensor) -> torch.Tensor:
        mem, pad = self.encode(src)
        x = self.drop(self.emb(dec))
        for layer in self.dec:
            x, _ = layer(x, mem, self.rope, mem_pad_mask=pad)
        return self.head(self.dec_norm(x))

    @torch.no_grad()
    def play(
        self,
        srcs: list[list[int]],
        ctrls: list[list[int]],
        tok: JuneTokens,
        plain: tuple[list[list[int]], list[list[int]]] | None = None,
        cfg: float = 1.0,
        temp_pos: float = 0.8,
        temp_hit: float = 0.8,
        temp_vel: float = 0.9,
        top_p: float = 0.95,
        max_tokens: int = 96,
        bias=None,
        seed: int | None = None,
    ) -> list[list[tuple[int, int, int]]]:
        """One bar per source. `plain` holds the same bars asked for with no controls, for guidance; `bias(row, hits, slot)`
        may add to the log-odds of (24 positions, 13 drums, end) before each choice."""
        dev = self.emb.weight.device
        n = len(srcs)
        guided = plain is not None and cfg > 1.001
        rows = srcs + (plain[0] if guided else [])
        pre = ctrls + (plain[1] if guided else [])
        S = max(map(len, rows))
        src = torch.zeros((len(rows), S), dtype=torch.long)
        for i, r in enumerate(rows):
            src[i, : len(r)] = torch.tensor(r)
        mem, pad = self.encode(src.to(dev))
        cross = [layer.cross_attn.project_kv(mem) for layer in self.dec]
        cache: list = [None] * len(self.dec)
        x = torch.tensor(pre, dtype=torch.long, device=dev)
        at = 0
        rng = np.random.default_rng(seed)
        hits: list[list[tuple[int, int, int]]] = [[] for _ in range(n)]
        slot = np.full(n, -1)
        fresh = np.zeros(n, dtype=bool)  # a position was just written and still needs its first hit
        done = np.zeros(n, dtype=bool)
        p0, h0 = tok.pos[0], tok.hit0

        for _ in range(max_tokens):
            h = self.emb(x)
            for i, layer in enumerate(self.dec):
                h, cache[i] = layer(h, mem, self.rope, mem_pad_mask=pad, self_kv_cache=cache[i], cross_kv_cache=cross[i], offset=at)
            at += x.shape[1]
            lg = self.head(self.dec_norm(h[:, -1])).float()
            if guided:
                lg = torch.log_softmax(lg, -1)
                lg = lg[n:] + cfg * (lg[:n] - lg[n:])
            lp = torch.log_softmax(lg, -1).cpu().numpy()
            nxt = np.zeros(n, dtype=np.int64)
            for r in range(n):
                if done[r]:
                    continue
                pos_lp = lp[r, p0 : p0 + N_SLOTS].copy()
                hv = lp[r, h0 : h0 + N_DRUMS * N_VELS].reshape(N_DRUMS, N_VELS)
                drum_lp = np.logaddexp.reduce(hv, axis=1)
                end_lp = lp[r, tok.eos]
                if bias is not None:
                    bp, bd, be = bias(r, hits[r], int(slot[r]))
                    pos_lp, drum_lp, end_lp = pos_lp + bp, drum_lp + bd, end_lp + be
                here = [d for s, d, _ in hits[r] if s == slot[r]]
                pos_lp[: slot[r] + 1] = -np.inf
                if fresh[r]:
                    pos_lp[:] = end_lp = -np.inf
                elif slot[r] < 0:
                    drum_lp[:] = -np.inf
                    if not hits[r]:
                        end_lp = -np.inf
                if here:
                    drum_lp[: here[-1] + 1] = -np.inf
                    if _HANDS[here].sum() >= 2:
                        drum_lp[_HANDS] = -np.inf
                    for a, b in _CLASH.items():
                        if b in here:
                            drum_lp[a] = -np.inf
                all_lp = np.concatenate([pos_lp / temp_pos, drum_lp / temp_hit, [end_lp / temp_pos]])
                if not np.isfinite(all_lp).any():
                    nxt[r], done[r] = tok.eos, True
                    continue
                k = _pick(all_lp, top_p, rng)
                if k < N_SLOTS:
                    slot[r], fresh[r], nxt[r] = k, True, p0 + k
                elif k < N_SLOTS + N_DRUMS:
                    d = k - N_SLOTS
                    v = _pick(hv[d] / temp_vel, top_p, rng)
                    hits[r].append((int(slot[r]), d, v))
                    fresh[r], nxt[r] = False, h0 + d * N_VELS + v
                else:
                    nxt[r], done[r] = tok.eos, True
            if done.all():
                break
            x = torch.from_numpy(np.concatenate([nxt, nxt]) if guided else nxt).to(dev)[:, None]
        return hits


def _pick(lp: np.ndarray, top_p: float, rng: np.random.Generator) -> int:
    p = np.exp(lp - lp.max())
    p /= p.sum()
    o = np.argsort(-p)
    c = np.cumsum(p[o])
    keep = o[: int(np.searchsorted(c, top_p)) + 1]
    q = p[keep] / p[keep].sum()
    return int(keep[np.searchsorted(np.cumsum(q), rng.random() * 0.999999)])


def june_loss(logits: torch.Tensor, labels: torch.Tensor, flat: torch.Tensor, tok: JuneTokens) -> tuple[torch.Tensor, torch.Tensor]:
    """(loss per token, valid). On a song with flat velocities a hit is scored on its drum alone, whatever velocity June would give it."""
    lp = F.log_softmax(logits.float(), -1)
    valid = labels != -100
    y = labels.clamp_min(0)
    nll = -lp.gather(-1, y[..., None])[..., 0]
    is_hit = valid & (y >= tok.hit0) & (y < tok.hit0 + tok.n_hits) & flat[:, None]
    if is_hit.any():
        drum = lp[..., tok.hit0 : tok.hit0 + tok.n_hits].unflatten(-1, (N_DRUMS, N_VELS)).logsumexp(-1)
        d = ((y - tok.hit0) // N_VELS).clamp(0, N_DRUMS - 1)
        nll = torch.where(is_hit, -drum.gather(-1, d[..., None])[..., 0], nll)
    return nll * valid, valid


def load_june(path: str | Path, device: str | torch.device) -> tuple[June, JuneTokens, dict]:
    ck = torch.load(path, map_location=device, weights_only=True)
    tok = JuneTokens()
    m = June(**ck["config"]).to(device)
    m.load_state_dict(ck["state"])
    return m.eval(), tok, ck
